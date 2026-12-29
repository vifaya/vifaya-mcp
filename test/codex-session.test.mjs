import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resumeId, rememberId, desktopReceipt, submitDesktop, voiceTitle } from '../dist/codex-session.js';

test('Voice runner persists only a validated thread ID for its own grant', async t => {
  const root = await mkdtemp(join(tmpdir(), 'vf-codex-'));
  t.after(() => rm(root, { recursive:true, force:true }));
  const file = join(root,'voice.thread');
  assert.equal(await resumeId(file), undefined);
  const id = randomUUID();
  await rememberId(file,id);
  assert.equal(await readFile(file,'utf8'),id);
  assert.equal(await resumeId(file),id);
  assert.equal(await resumeId(join(root,'other.thread')),undefined);
  await assert.rejects(rememberId(file,'invalid'));
  assert.equal(await resumeId(file),id);
  await writeFile(file,'invalid');
  await assert.rejects(resumeId(file));
});

test('Codex app-server starts an interactive thread, resumes its exact ID and respects a desktop writer', async t => {
  const { VifayaBotDaemon } = await import('../dist/daemon-runner.js');
  const root = await mkdtemp(join(tmpdir(),'vf-rpc-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const id = randomUUID();
  const archived = randomUUID();
  await writeFile(join(root,'app-server'), `
    const readline = require('node:readline');
    const reply = data => console.log(JSON.stringify(data));
    const id = '${id}';
    readline.createInterface({input:process.stdin}).on('line',line => {
      const req = JSON.parse(line);
      if (req.id === 1) reply({id:1,result:{}});
      if (req.method === 'project/list') {
        reply({id:5,result:{data:[
          {id:'other',name:'SampleProject',roots:[{path:'/other'}]},
          {id:'selected',name:'SampleProject',roots:[{path:'${root}'}]},
        ]}});
      }
      if (req.id === 2) {
        if (req.method === 'thread/start' && req.params.projectId !== 'selected') process.exit(7);
        if (req.params.approvalPolicy !== 'never' || req.params.sandbox !== 'read-only') process.exit(2);
        if (req.method === 'thread/fork') process.exit(4);
        if (req.method === 'thread/resume' && req.params.threadId === '${archived}') {
          return reply({id:2,error:{code:-32600,message:'session ${archived} is archived. Run codex unarchive ${archived} to unarchive it first.'}});
        }
        if (req.method === 'thread/resume' && req.params.threadId !== id) {
          return reply({id:2,error:{message:'already has an active writer'}});
        }
        reply({id:2,result:{thread:{id,projectId:req.params.projectId}}});
      }
      if (req.method === 'turn/start') {
        if (req.params.threadId !== id) process.exit(3);
        reply({id:3,result:{turn:{id:'voice'}}});
        // A desktop keyboard turn on the same thread must not complete the voice command.
        reply({method:'item/completed',params:{threadId:id,turnId:'keyboard',item:{type:'agentMessage',text:'wrong'}}});
        reply({method:'turn/completed',params:{threadId:id,turn:{id:'keyboard',status:'completed'}}});
        if (!req.params.input[0].text.includes('resume')) return;
      }
      if (req.method === 'thread/name/set' || req.method === 'turn/start') {
        if (req.method === 'thread/name/set' && req.params.name !== 'test') process.exit(8);
        reply({method:'item/completed',params:{threadId:id,turnId:'voice',item:{type:'agentMessage',text:'3619'}}});
        reply({method:'turn/completed',params:{threadId:id,turn:{id:'voice',status:'completed'}}});
      }
    });
  `);
  const daemon = new VifayaBotDaemon({}, {runner:'codex'});
  for (const key of [undefined,id]) {
    assert.deepEqual(await daemon.codexTurn(process.execPath,root,key,key ? 'resume' : 'test','test'),{id,text:'3619'});
  }
  await assert.rejects(daemon.codexTurn(process.execPath,root,archived,'test'),/CODEX_THREAD_ARCHIVED/);
  const busy = randomUUID();
  await assert.rejects(daemon.codexTurn(process.execPath,root,busy,'busy'),/DESKTOP_HANDOFF/);
});

test('voice titles omit instructions and desktop receipts cannot replay an older answer', () => {
  assert.equal(voiceTitle('请帮我计算 48 加 19，只回答数字。'), '计算 48 加 19');
  const previous = { id:'a',status:'completed',items:[
    {type:'userMessage',content:[{text:'加一\n'}]},
    {type:'agentMessage',text:'68'},
  ]};
  assert.equal(desktopReceipt([previous],'a','加一'),undefined);
  const next = {...previous,id:'b'};
  assert.equal(desktopReceipt([next,previous],'a','别的任务'),undefined);
  assert.throws(() => desktopReceipt([{...next,status:'interrupted'},previous],'a','加一'),/CODEX_TURN_FAILED/);
  assert.equal(desktopReceipt([next,previous],'a','加一'),'68');
});

test('archived chat sends a safe English badge error within the firmware byte limit', async () => {
  const {VifayaBotDaemon} = await import('../dist/daemon-runner.js');
  const {BOT_STATE} = await import('../dist/protocol.js');
  const updates = [];
  const daemon = new VifayaBotDaemon({
    allocBotReqId: () => 7,
    updateProgress: async update => updates.push(update),
  }, {runner:'codex', log:()=>{}});
  daemon.runCliPlannerAndExecutor = async () => { throw Error('CODEX_THREAD_ARCHIVED'); };
  for (const [locale,title] of [['zh-CN','Codex chat archived'],['en-US','Codex chat archived']]) {
    const result = await daemon.handleVoiceCommand({id:'test', transcript:'continue',locale});
    assert.equal(result.status,'error');
    assert.equal(updates.at(-1).state,BOT_STATE.ERROR);
    assert.equal(updates.at(-1).title,title);
    assert.ok(Buffer.byteLength(title) <= 32);
  }
});

test('revoked handoff never launches the desktop helper', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(submitDesktop(randomUUID(), 'test', controller.signal), /DAEMON_STOPPED/);
});
