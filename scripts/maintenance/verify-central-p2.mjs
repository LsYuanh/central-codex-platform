// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

if (!process.argv.includes('--browser-only')) {
  // Includes the normal central-management-service tests and P1 regressions.
  await import('./verify-central-p1.mjs');
}
const test = spawnSync('cargo', ['test','--offline','--locked','-p','central-management-service',
  '--test','host','p2::browser_key_and_tabs','--','--ignored','--exact','--nocapture'], {
  cwd:fileURLToPath(new URL('../../',import.meta.url)), windowsHide:true, encoding:'utf8', timeout:180000,
  stdio:['ignore','pipe','inherit'], env:{...process.env,CENTRAL_SERVICE_QA_NODE:process.execPath},
});
process.stdout.write(test.stdout ?? '');
if (test.error || test.status !== 0 || !/test result: ok\. 1 passed;/.test(test.stdout)) {
  throw Error('P2 browser check failed');
}
console.log('P2 local only. Pending OS service, direct LAN/VPN browser trust and live gateway acceptance.');
