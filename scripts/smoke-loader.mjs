/**
 * 把 `cortico/<路径>` 解析到 Coopanion 自带的框架源码，让这个包能在框架之外跑起来做冒烟测试。
 * 只在 scripts/smoke.mjs 里用，扩展真正加载时由 Cortico 的运行时钩子接管。
 */
import { register } from 'node:module';

register('./smoke-hooks.mjs', import.meta.url);
