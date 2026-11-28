/**
 * 发给模型的工具声明。
 *
 * 名字统一用 imggen_ 前缀：Cortico 的工具名在一个 bot 内全局唯一，撞名会让整个 World 挂不上。
 * description 写清楚参数、行为与回执，使用时机写在 ENV_PROMPT.md 里，两边不重复。
 */
import type { DescribeText, ToolSpec } from 'cortico/core/types.ts';

/** 自描述里给人看的一句话，和声明放在一起，describe.json 由它生成。 */
export const SUMMARIES: Record<string, DescribeText> = {
  imggen_draw: { zh: '按描述和参考库画一张图，存本地并发到 QQ。', en: 'Draws an image using the reference library, saves it and sends it to QQ.' },
  imggen_redraw: { zh: '拿一张已有的图当底图改图（图生图）。', en: 'Redraws an existing image with a prompt (img2img).' },
  imggen_send: { zh: '把之前画好的图再发一次，不重新生成。', en: 'Resends an image that was already generated.' },
  imggen_list: { zh: '列出本地已生成的图。', en: 'Lists generated images on disk.' },
  imggen_library: { zh: '查本地参考库（人物/服饰/场景/道具），也能把图存成新条目。', en: 'Queries or edits the local reference library.' },
  imggen_jobs: { zh: '查后台出图任务的进度（本地出图时用）。', en: 'Checks background drawing jobs.' },
  imggen_comfy: { zh: '看/改本地 ComfyUI 的设置（用哪个 LoRA、哪个工作流）。', en: 'Views or changes local ComfyUI options (LoRA, workflow).' },
};

const LIBRARY_CATEGORY = {
  type: 'string',
  enum: ['characters', 'outfits', 'scenes', 'props'],
  description: '库分类：characters 人物 / outfits 服饰 / scenes 场景 / props 道具。',
} as const;

export const TOOL_DECLS: ReadonlyArray<ToolSpec> = [
  {
    name: 'imggen_draw',
    tags: ['act'],
    description:
      '画图存本地并发 QQ。prompt 写画面；神态/动作/镜头/光线用关键词；人物/服饰/场景/道具填库名；to 抄 meta 的 conv。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: { type: 'string', description: '画面本身：谁在做啥、在哪、什么风格。一到两句；本地写英文 tag' },
        characters: { type: 'array', items: { type: 'string' }, description: '人物名（库里的）' },
        outfits: { type: 'array', items: { type: 'string' }, description: '服饰名，不填自动配' },
        scene: { type: 'string', description: '场景名' },
        props: { type: 'array', items: { type: 'string' }, description: '道具名' },
        situation: { type: 'string', description: '情境关键词（定整体场合）' },
        expression: { type: 'string', description: '神态关键词' },
        pose: { type: 'string', description: '动作关键词' },
        shot: { type: 'string', description: '镜头关键词' },
        light: { type: 'string', description: '光线，不填用情境默认' },
        size: { type: 'string', description: '尺寸，如 1024x1024' },
        count: { type: 'integer', minimum: 1, maximum: 4, description: '张数，默认 1' },
        lora: { type: 'string', description: '单次指定角色 LoRA 文件名（不改默认设置）' },
        loras: { type: 'array', items: { type: 'string' }, description: '单次指定多个 LoRA 文件名（多角色同框时按顺序串联）' },
        workflow: { type: 'string', description: '单次指定工作流模板文件名或路径' },
        arch: { type: 'string', enum: ['krea2', 'anima', 'moss'], description: '单次或临时指定本地架构' },
        to: { type: 'string', description: 'group:<群号> / private:<QQ号>' },
        caption: { type: 'string', description: '跟图一起说的话' },
        send: { type: 'boolean', description: 'false = 只存不发' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'imggen_redraw',
    tags: ['act'],
    description:
      '以图改图（仅本地 ComfyUI）：用已有图当底图按 prompt 重绘，保留构图位置。file 不填用最新图，denoise 默认 0.55（0.3 微调/0.7 大改）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file: { type: 'string', description: '底图文件名或绝对路径；不填=最新一张' },
        prompt: { type: 'string', description: '改完要变成什么样，写英文 tag 更稳' },
        denoise: { type: 'number', minimum: 0.1, maximum: 0.95, description: '重绘幅度，默认 0.55' },
        lora: { type: 'string', description: '单次指定 LoRA 文件名' },
        loras: { type: 'array', items: { type: 'string' }, description: '单次指定多个 LoRA 文件名' },
        to: { type: 'string', description: 'group:<群号> / private:<QQ号>' },
        caption: { type: 'string', description: '跟图一起说的话' },
        send: { type: 'boolean', description: 'false = 只存不发' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'imggen_send',
    tags: ['act'],
    description:
      '把生成过的图再发一次（不重新生成、不花钱）。file 填 imggen_list 给的文件名，不填发最新一张。'
      + '对方说「再发一次」时用它，别重新画。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file: { type: 'string', description: '文件名；不填=最新一张' },
        to: { type: 'string', description: 'group:<群号> / private:<QQ号>' },
        caption: { type: 'string', description: '跟图一起说的话' },
      },
      required: [],
    },
  },
  {
    name: 'imggen_list',
    tags: ['read'],
    description: '列出已生成的图（文件名/大小/时间）和保存目录。给 imggen_send 挑文件名时用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多几张，默认 10' },
      },
      required: [],
    },
  },
  {
    name: 'imggen_library',
    tags: ['read', 'act'],
    description:
      '本地参考库（人物/服饰/场景/道具）：list 看清单，get 看某条设定与参考图，'
      + 'add 存新条目（file 填路径或 http 地址），update 改字段，remove 挪回收站。'
      + '出图前不确定名字就 list，别猜。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'add', 'update', 'remove'], description: '要做的事。' },
        category: LIBRARY_CATEGORY,
        name: { type: 'string', description: '条目名' },
        description: { type: 'string', description: '外观，只写长相/设计' },
        aliases: { type: 'array', items: { type: 'string' }, description: '别名' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签' },
        persona: { type: 'string', description: '人设，不外发' },
        expressions: { type: 'string', description: '神态特点' },
        defaultOutfit: { type: 'string', description: '默认服饰名' },
        outfitByContext: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: '情境→服饰，如 {"睡前":"睡衣"}'
        },
        file: { type: 'string', description: '参考图路径或 URL' },
      },
      required: ['action'],
    },
  },
  {
    name: 'imggen_jobs',
    tags: ['read'],
    description:
      '查后台出图任务（本地出图很慢时 imggen_draw 会先回任务号，画好自动发）。'
      + '想知道「画好了没」才查，正常闲聊不用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 20, description: '最多几条，默认 5' },
      },
      required: [],
    },
  },
  {
    name: 'imggen_comfy',
    tags: ['read', 'act'],
    description:
      '本地 ComfyUI 设置：status 看状态，list 列可用 LoRA/模板，set 改 backend/model/lora/loras/workflow，profiles/useProfile/saveProfile 管档案。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
          q: { type: 'string', description: 'list 时按关键词过滤 LoRA / 工作流名' },
        action: {
          type: 'string',
          enum: ['status', 'list', 'set', 'profiles', 'useProfile', 'saveProfile', 'restart', 'workflow', 'freeMemory', 'interrupt'],
          description: 'status 看状态；list 列 LoRA/工作流；set 改后端/模型/LoRA/工作流；profiles 列档案；useProfile 切档案；saveProfile 存档案；workflow 看当前模板LoRA与触发词；freeMemory 释放显存；interrupt 中断当前任务',
        },
        backend: { type: 'string', enum: ['local', 'cloud'], description: 'set：local/cloud' },
        model: { type: 'string', enum: ['krea2', 'anima', 'moss'], description: 'set：本地模型架构（krea2 / anima / moss）' },
        lora: { type: 'string', description: 'set：角色 LoRA 文件名，空=不挂' },
        loras: { type: 'array', items: { type: 'string' }, description: 'set：多个角色/画风 LoRA 文件名列表' },
        workflow: { type: 'string', description: 'set：工作流文件名，空=内置' },
        profile: { type: 'string', description: 'useProfile/saveProfile：档案名' },
        apiKey: { type: 'string', description: 'saveProfile：顺手把这个档案的 key 存下来（可选）' },
      },
      required: ['action'],
    },
  },
];

/** 按名字取声明；缺了直接抛，免得装配时静默少一个工具。 */
export function decl(name: string): ToolSpec {
  const found = TOOL_DECLS.find((t) => t.name === name);
  if (!found) throw new Error('工具声明缺失：' + name);
  return found;
}
