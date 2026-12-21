// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Entirely disposable repositories. No global identity, credentials, origin or network is used.
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const baseline = Array.from({length: 28}, (_, i) => 'original-' + (i+1) + '\n').join('');
export const edited = baseline.replace('original-3\n','chosen-first\n').replace('original-25\n','chosen-second\n');
export const key = 'V1_GIT_SYNTHETIC_SECRET';
export const secret = 'synthetic-value-should-stay-local-42';
export const actionConfig = () => JSON.stringify({ actions: [
  { id:'prepare', label:'准备项目', program:process.execPath, args:['-e','console.log(process.env.API_KEY, process.cwd())'], env:{ API_KEY:key } },
  { id:'fail', program:process.execPath, args:['-e','console.error("fixture-fail");process.exit(9)'] },
  { id:'wait', program:process.execPath, args:['-e','require("node:fs").writeFileSync("started.tmp","ok");setInterval(()=>{},1000)'] },
] });

export async function fixture() {
  const root = await mkdtemp(join(tmpdir(),'yuan-git-'));
  const repo = join(root,'main repo');
  const ordinary = join(root,'ordinary');
  const bare = join(root,'local-only.git');
  const home = join(root,'home');
  for (const path of [repo,ordinary,home,join(repo,'.yuanzhou')]) await mkdir(path);
  const env = { HOME:home, USERPROFILE:home, XDG_CONFIG_HOME:home, GIT_CONFIG_GLOBAL:join(home,'config'),
    GIT_CONFIG_NOSYSTEM:'1', GIT_TERMINAL_PROMPT:'0', YUANZHOU_WORKBENCH_DATA_DIR:await mkdtemp(resolve('target/v1-git-')),
    [key]:secret };
  const git = (cwd,...args) => execFileSync('git',args,{
    cwd, env:{ ...Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('GIT_'))), ...env },
    windowsHide:true, stdio:['ignore','pipe','pipe'], encoding:'utf8',
  }).trimEnd();
  function init(cwd) {
    git(cwd,'init','-b','main');
    git(cwd,'config','user.name','YuanZhou Fixture');
    git(cwd,'config','user.email','fixture@example.invalid');
    git(cwd,'config','core.autocrlf','false');
    git(cwd,'config','commit.gpgsign','false');
  }
  await writeFile(env.GIT_CONFIG_GLOBAL,'');
  init(repo);
  await writeFile(join(repo,'alpha.txt'),baseline);
  await writeFile(join(repo,'beta 名称.txt'),'original beta\n');
  await writeFile(join(repo,'gamma.txt'),'untouched\n');
  await writeFile(join(repo,'.gitignore'),'*.tmp\n');
  await writeFile(join(repo,'.yuanzhou','actions.json'),actionConfig());
  git(repo,'add','--all'); git(repo,'commit','-m','fixture');
  git(root,'init','--bare','-b','main',bare);
  git(repo,'remote','add','origin',bare);
  return {root,repo,ordinary,bare,home,env,git,init};
}

export function operations(agent, repository) {
  const call = (action, params={}, options={}) => agent.call('git',action,{path:repository,...params},options)
    .catch(error => { throw new Error('git.' + action + ': ' + error.message); });
  const inspect = (params={}) => call('inspect',params);
  const apply = async (action,params={},options={}) => {
    const {version} = await inspect({path:params.path ?? repository});
    return call(action,{version,confirmed:true,...params},options);
  };
  const diff = async (file,scope='worktree',params={}) => {
    const { version, base } = await inspect({path:params.path ?? repository});
    return call('diff',{file,scope,version,base,...params});
  };
  return {call,inspect,apply,diff};
}
