/**
 * 扩展入口：一个 World（Cortico API 6），提供「参考库 + 关键词 + 画图并发到 QQ」的能力。
 *
 * Coopanion 自带的 tsx 直接加载这个 .ts，不需要构建步骤。
 */
import { describeTools, type WorldDefinition } from 'cortico/world.ts';
import { DEFAULTS, normalizeConfig, type ImggenConfig } from './config.ts';
import { SUMMARIES, TOOL_DECLS } from './tools.ts';
import { ImggenWorld } from './world.ts';

export const IMGGEN: WorldDefinition<ImggenConfig> = {
  id: 'imggen',
  label: '鱼的生图包',
  defaults: () => ({ ...DEFAULTS }),
  preflight: (ctx) => {
    normalizeConfig(ctx.cfg);
  },
  create: (ctx) => new ImggenWorld(ctx),
  describe: {
    tools: describeTools(TOOL_DECLS, SUMMARIES),
    events: [],
  },
};

export default IMGGEN;
export { DEFAULTS, normalizeConfig, type ImggenConfig } from './config.ts';
export { ImggenWorld } from './world.ts';
