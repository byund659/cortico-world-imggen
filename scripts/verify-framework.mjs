/**
 * 用框架自带的 dry-mount 校验 World：构造、工具名冲突、配置路径、状态灯数量、提示词变量一致性。
 * 这是 Cortico 自己的校验器，比自己写的冒烟更严格（比如配置组的 owner / id 格式、灯的条数）。
 *
 * 用法：node --experimental-transform-types --no-warnings scripts/verify-framework.mjs
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const FRAMEWORK = process.env.CORTICO_SRC
  || 'H:/大肥鱼桌宠/Coopanion/resources/app/build/cortico/src';
const { dryMountWorld } = await import(pathToFileURL(resolve(FRAMEWORK, 'extensions/dry-mount.ts')).href);
const mod = await import('../src/definition.ts');

const scratch = mkdtempSync(join(tmpdir(), 'imggen-dry-'));
const report = await dryMountWorld(mod.default ?? mod.IMGGEN, {
  scratchDir: scratch,
  packageDir: resolve('.'),
  language: 'zh',
});

for (const line of report.ok) console.log('OK    ' + line);
for (const line of report.warnings) console.log('WARN  ' + line);
for (const line of report.failures) console.log('FAIL  ' + line);

if (report.failures.length) {
  console.log('\n' + report.failures.length + ' 项不合格');
  process.exit(1);
}
console.log('\n框架 dry-mount：通过（' + report.ok.length + ' 项检查，' + report.warnings.length + ' 条提醒）');
