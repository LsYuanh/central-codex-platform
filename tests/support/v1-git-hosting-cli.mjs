// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Offline test companion for v1-git-hosting.mjs. No network, SSH or GitHub CLI.
// Git's configured transport talks only to a newly created bare repository.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const [mode,...args] = process.argv.slice(2);
const root = process.env.V1_HOSTING_ROOT;
assert(root && basename(root).startsWith('yuan-git-'));
assert.equal(realpathSync(process.cwd()),realpathSync(join(root,'main repo')));
const file = join(root,'hosting.json');
const record = data => appendFileSync(join(root,'events.jsonl'),JSON.stringify(data)+'\n');
const state = JSON.parse(readFileSync(file,'utf8'));
const project = 'code.example.invalid/team/repo';
const url = n => 'https://' + project + '/pull/' + n;

if (mode === 'transport') {
  assert(args.includes('git@code.example.invalid'));
  const operation = args.at(-1);
  const service = operation === "git-upload-pack '/team/repo.git'" ? 'upload-pack'
    : operation === "git-receive-pack '/team/repo.git'" ? 'receive-pack' : undefined;
  assert(service, 'Unexpected transport operation');
  record({service});
  const loseReply = service === 'receive-pack' && state.mode === 'lost-push';
  const git = spawn(process.env.V1_HOSTING_GIT,[service,join(root,'local-only.git')],{
    stdio:['inherit',loseReply ? 'pipe' : 'inherit','inherit'], windowsHide:true,
  });
  if (loseReply) {
    // Pass the complete reference advertisement through. Drop the subsequent
    // server status after accepting the pack, just like a broken return link.
    let advertisement = true, pending = Buffer.alloc(0);
    git.stdout.on('data', chunk => {
      if (!advertisement) return;
      pending = Buffer.concat([pending,chunk]);
      while (pending.length >= 4) {
        const size = parseInt(pending.subarray(0,4).toString('ascii'),16);
        assert(Number.isInteger(size) && (size === 0 || size >= 4));
        if (pending.length < size) return;
        process.stdout.write(pending.subarray(0,size || 4));
        if (!size) { advertisement = false; return; }
        pending = pending.subarray(size);
      }
    });
  }
  const [status] = await once(git,'close');
  if (loseReply && status === 0) record({dropped:'push'});
  process.exitCode = loseReply ? 1 : (status ?? 1);
} else {
  assert.equal(mode,'gh');
  assert.equal(process.env.GH_PROMPT_DISABLED,'1');
  assert.equal(process.env.GH_NO_UPDATE_NOTIFIER,'1');
  assert.equal(process.env.GIT_TERMINAL_PROMPT,'0');
  const opt = name => {
    const index = args.indexOf('--' + name);
    assert(index >= 0 && index + 1 < args.length,'Missing option ' + name);
    return args[index+1];
  };
  assert.equal(opt('repo'),project);
  const op = args.slice(0,2).join(' ');
  const write = ['pr create','pr comment','pr merge'].includes(op);
  const body = ['pr create','pr comment'].includes(op) ? readFileSync(0,'utf8') : null;
  record({op,args,body});
  if (state.mode === 'auth') process.exit(4);
  if (state.mode === 'bad-query') {
    process.stdout.write('{not-json');
    process.exit(0);
  }
  const details = number => ({
    number, title:'Test PR ' + number, state:state.status, url:url(number),
    baseRefName:'main',headRefName:'topic',headRefOid:state.head,isDraft:false,
    mergeable:'MERGEABLE',reviewDecision:'APPROVED',
  });
  if (op === 'pr list' || op === 'run list') {
    assert(args.includes('--json'));
    if (op === 'pr list') assert.equal(opt('state'),'all');
    else assert.equal(opt('branch'),'topic');
    const rows = Array.from({length:Math.min(55,Number(opt('limit')))},(_,i) => op === 'pr list'
      ? details(i+1)
      : {databaseId:i+1,name:'Check '+(i+1),status:'completed',conclusion:i===0?'failure':'success',
        url:'https://'+project+'/actions/runs/'+(i+1),headSha:state.head});
    if (state.mode === 'wrong-project') rows[0].url = rows[0].url.replace('/team/', '/other/');
    if (state.mode === 'redact') rows[0].url += '?fixture=private-marker';
    console.log(JSON.stringify(rows));
  } else if (op === 'pr view') {
    const pr = details(Number(args[2]));
    if (pr.number === 22 && state.created) {
      pr.isDraft = true;
      if (state.mode === 'moved-head') pr.headRefOid='0'.repeat(40);
      if (state.mode === 'changed-base') pr.baseRefName='other';
      if (state.mode === 'published') pr.isDraft=false;
    }
    if (state.mode === 'wrong-pr') pr.number++;
    if (state.mode === 'wrong-project') pr.url = 'https://other.example.invalid/team/repo/pull/' + pr.number;
    if (state.mode === 'draft') pr.isDraft = true;
    if (state.mode === 'change-target') {
      execFileSync(process.env.V1_HOSTING_GIT,['remote','set-url','origin','ssh://git@code.example.invalid/other/repo.git'],
        {windowsHide:true,stdio:'ignore'});
    }
    if (state.mode === 'redact') pr.url += '?fixture=private-marker';
    console.log(JSON.stringify(pr));
  } else if (write) {
    if (op === 'pr create') {
      assert.equal(opt('base'),'main');
      assert.equal(opt('head'),'topic');
      assert.equal(opt('title'),'Fixture draft');
      assert(args.includes('--draft'));
      state.created = (state.created ?? 0)+1;
    } else if (op === 'pr comment') {
      state.comments = (state.comments ?? 0)+1;
    } else {
      assert.equal(opt('match-head-commit'),state.head);
      assert(args.includes('--squash'));
      if (state.mode !== 'queued') state.status = 'MERGED';
    }
    if (body !== null) assert.equal(opt('body-file'),'-');
    writeFileSync(file+'.new',JSON.stringify(state));
    renameSync(file+'.new',file);
    record({accepted:op});
    if (state.mode === 'lost') process.exit(1);
    if (state.mode === 'hang') setInterval(()=>{},1000);
    else if (state.mode === 'wrong-result') console.log('https://other.example.invalid/team/repo/pull/22');
    else if (state.mode !== 'empty' && op !== 'pr merge') {
      console.log(url(op === 'pr create' ? 22 : Number(args[2])) + (op === 'pr comment' ? '#issuecomment-88' : ''));
    }
  } else {
    throw Error('Unexpected gh operation');
  }
}
