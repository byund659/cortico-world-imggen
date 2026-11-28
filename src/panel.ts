/**
 * 把配置段自动渲染成设置页的表单。
 *
 * Cortico 的 World 页面吃一份 JSON Schema；这里按 defaults 的字段类型推出来，省得手写一遍。
 * 每个字段的标题和说明从 FIELD_META 取，所以面板里看到的是人话，不是 endpoint / maxBytes 这种键名。
 */
import type { ConfigGroup, ConfigProperty } from 'cortico/core/types.ts';

type FieldMeta = { title?: string; description?: string };

function propertyFor(value: unknown): ConfigProperty | undefined {
  if (typeof value === 'string') return { type: 'string', title: '', 'x-hot': true } as ConfigProperty;
  if (typeof value === 'boolean') return { type: 'boolean', title: '', 'x-hot': true } as ConfigProperty;
  if (typeof value === 'number' && Number.isFinite(value)) return { type: 'number', title: '', 'x-hot': true } as ConfigProperty;
  return undefined;
}

const SECONDARY_KEYS = new Set([
  'comfyAnimaUnet', 'comfyAnimaClip', 'comfyMossUnet', 'comfyMossClip', 'comfyMossVae',
  'comfyUnet', 'comfyClip', 'comfyClipGguf', 'comfyVae',
  'comfyTemplateTriggerMode', 'comfyTemplateFilterWords', 'comfyTriggerBlocklist',
  'comfyRestartOnArchSwitch', 'comfyRestartTimeoutMs', 'comfyStallMs', 'comfyStallMsKrea2',
  'comfyAutoRetry', 'comfyDownscaleOnStall', 'comfyPlainPrompt',
  'directorBaseUrl', 'directorModel', 'directorApiKey', 'directorApiKeySecret',
  'extraBody', 'timeoutMs', 'maxBytes', 'snowlumaConfigDir', 'onebotTokenSecret', 'apiKeySecret',
]);

export function configGroupFor(
  worldId: string,
  title: string,
  defaults: Record<string, unknown>,
  fields: Record<string, FieldMeta>,
  note: string,
): ConfigGroup {
  const properties: Record<string, ConfigProperty> = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (key === 'enabled') continue; // 启停由宿主 World 页管，不在配置表单里重复
    const prop = propertyFor(value);
    if (!prop) continue;
    const isSecondary = SECONDARY_KEYS.has(key);
    properties['worlds.' + worldId + '.' + key] = {
      ...prop,
      ...(fields[key] ?? {}),
      title: fields[key]?.title ?? key,
      ...(isSecondary ? { 'x-hot': false } : {}),
    } as ConfigProperty;
  }
  return {
    id: 'world:' + worldId,
    owner: 'world:' + worldId,
    schema: { type: 'object', title, description: note, properties } as ConfigGroup['schema'],
  };
}
