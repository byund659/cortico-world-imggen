/**
 * 从 src/tools.ts 生成 describe.json。
 *
 * 自描述是给人和扩展市场看的（不执行扩展代码），所以必须和代码里的声明保持一致。
 * 改完 TOOL_DECLS 或 SUMMARIES 后跑一次：npm run describe
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUMMARIES, TOOL_DECLS } from '../src/tools.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const target = join(root, pkg.cortico?.describe ?? 'describe.json');

const tools = TOOL_DECLS.map(({ name, description, parameters, tags }) => ({
  name,
  description,
  parameters,
  tags: [...tags],
  summary: SUMMARIES[name],
}));

writeFileSync(target, JSON.stringify({ tools, events: [] }, null, 2) + '\n', 'utf8');
console.log('写入 ' + target + '：' + tools.length + ' 个工具');
