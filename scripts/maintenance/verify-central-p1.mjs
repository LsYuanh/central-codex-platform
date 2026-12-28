// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Local, reproducible P1 checks. Do not install services or run live opt-in tests.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../../', import.meta.url));
const passed = [];
function check(name, executable, args, env = process.env, exact = false) {
  console.log(`[P1] ${name}`);
  const run = spawnSync(executable, args, {
    cwd, env, windowsHide: true, timeout: 900_000, encoding: 'utf8',
    stdio: ['ignore', exact ? 'pipe' : 'inherit', 'inherit'],
  });
  if (exact) process.stdout.write(run.stdout ?? '');
  if (run.error || run.status !== 0 || (exact && !/test result: ok\. 1 passed;/.test(run.stdout))) {
    throw Error(`P1 failed: ${name} (${run.error?.code ?? run.status})`);
  }
  passed.push(name);
}

if (!['darwin','win32'].includes(process.platform)) throw Error('P1 requires macOS or Windows');
const packages = ['-p','central-management','-p','central-management-service','-p','central-app'];
const isolated = {...process.env, CENTRAL_SERVICE_QA_NODE: process.execPath};
const optIn = (name, test) => check(name, 'cargo',
  ['test','--locked','--offline','-p','central-management','--lib',test,'--','--ignored','--exact'],
  isolated, true);

check('format', 'cargo', ['fmt','--all','--','--check']);
check('compile', 'cargo', ['check','--locked','--offline',...packages,'-p','desktop-spike']);
check('host, IPC, credentials and legacy app', 'cargo', ['test','--locked','--offline',...packages]);
if (process.platform === 'win32') {
  optIn('owned process tree', 'service_process::tests::native_lifecycle_qa');
} else {
  check('guardian build', 'cargo', ['build','--locked','--offline','-p','central-management-service']);
  const meta = spawnSync('cargo', ['metadata','--no-deps','--format-version','1','--locked','--offline'], {cwd,encoding:'utf8'});
  if (meta.status !== 0) throw Error('Cargo target directory unavailable');
  check('guardian',process.execPath,['tests/smoke/central-macos-lifecycle-smoke.mjs',
    JSON.parse(meta.stdout).target_directory + '/debug/central-management-service',process.execPath]);
}
optIn('loopback proxy and TLS', 'runtime_updates::network_tests::native_update_downloads_use_proxy_with_tls_redirect_and_bypass_checks');
check('gateway build', process.execPath, ['node_modules/typescript/bin/tsc','-b','services/central-gateway/tsconfig.json']);
check('service metrics', process.execPath, ['tests/smoke/central-service-host-smoke.mjs','--metrics-only']);
console.log(JSON.stringify({
  scope:'local P1 only', platform:process.platform, passed,
  pending:['OS service registration and cold boot','dedicated OS identity','pinned gateway with real model and client'],
},null,2));
