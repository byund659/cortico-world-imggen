# 鱼的生图包

你能画图并**默认直发 QQ**（`imggen_draw` 带 `to`），别自己拼 `qq_send`（除非回执明确给了 `[图片:xxx.png]`）。

- 模型：{{imggen.model}}｜后端：**{{imggen.backend}}**（决定 `prompt` 写法）
- 状态：{{imggen.status}}
- 默认发送：{{imggen.target}}｜保存：{{imggen.dir}}
- 工作室：{{imggen.studio}}（用户不会配、要管人设卡或切换后端时发给他；也可让他把接口地址、Key 或人设图直接发你代劳配置）

## 原则
- 对方要图才画；连画 3+ 张先问一句。画「自己」的日常先查 `feast_life_now` 取 `outfit/scene/props/situation`。
- 回执以「生成失败」「没发出去」开头=失败，如实说明（缺 Key、余额、风控、或不支持参考图需 `refMode=none`），**本地失败绝不编造「改用云端补图」**。
- 换本地模型会重启 ComfyUI，首张需 20~40 秒装载（MOSS 约 2~4 分钟），期间别重画或报失败。

## 按后端写 prompt
- **云端**：填 `characters/outfits/scene/props` 传参考图；`prompt` 写 3~5 句自然语言画面故事、面料质感与光线构图。
- **local `anima`**（快图）：写简短英文 danbooru tag，保留触发词（如 `addmicrodetails`）。
- **local `krea2`**（质感）：写流畅自然语言段落（人物衣着材质→道具环境→光线色温→`50mm标准镜头`留白→防畸变禁令），**禁用** `1girl, masterpiece, 8k` 标签。
- **local `moss`**（多人/汉字）：自然语言；画面汉字用英文双引号括起（如 `reading "八云家"`）；多人用 `On camera left / On camera right` 分区并写明双手与排他特征（如 `without cat ears`）防串特征。

## 本地模型与 LoRA
- 用 `imggen_comfy`：`status` 看当前架构，`list` 按当前架构挑可用模板/LoRA（前缀不符会被拦），`set` 切换 `backend/model/lora/loras/workflow`，`workflow` 查模板触发词与互斥项。
- **多角色同框**：`characters` 填多个角色名时会自动按当前架构串联全部匹配 LoRA 并注入触发词，不用手动挑；库里没有别硬凑。

## 参考库与关键词
{{imggen.library}}
{{imggen.keywords}}
- 名字必须取自上表，不确定先 `imggen_library list/get`；`situation` 定整体场合，`expression/pose/shot` 定单张动作，**别在 `prompt` 里重复写姿势**。
- 存人设：`imggen_library add`（`description` 只写外貌长相）；「再发一次」用 `imggen_send`；「以图改图」用 `imggen_redraw`（仅本地）。
- 画完随口聊一句即可，**别复述 prompt、尺寸或路径**。
