// 验证 1) 协议端自动跟随 2) 降级可用 3) 配置项齐全
import { DEFAULTS, normalizeConfig } from '../src/config.ts';

const cfg = normalizeConfig({
  ...DEFAULTS,
  requestStyle: 'comfyui',
  comfyUrl: 'http://127.0.0.1:8188',
  onebotHttpUrl: 'http://127.0.0.1:3000',      // 故意填错的旧端口
  snowlumaConfigDir: 'H:/肥鱼机器人/QQ Agent/resources/app/snowluma/config',
  onebotAutoDiscover: true,
});

console.log('配置项：');
console.log('  onebotAutoDiscover   =', cfg.onebotAutoDiscover);
console.log('  snowlumaConfigDir    =', cfg.snowlumaConfigDir);
console.log('  fallbackToCloud      =', cfg.fallbackToCloud);
console.log('  comfyDownscaleOnStall=', cfg.comfyDownscaleOnStall);
console.log('  手填的 onebotHttpUrl  =', cfg.onebotHttpUrl, '（应该被自动覆盖成 3002）');
