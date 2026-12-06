/* 任务提示词：把「这一轮要做什么」写成模型读得懂的段落。
 *
 * 为什么独立成文件：本地 agent 循环（lib/agent.mjs）和 opencode 派发
 * （lib/runners/opencode.mjs）都要用同一套口径。放在 vh.mjs 里会让两个
 * runner 都去 import 一个 3000 行的 CLI 入口，耦合反过来。
 *
 * 保持纯拼装：只消费调用方传入的参数与纯函数规则（content-profile.mjs），
 * 不直接扫 materials/ 或 方案.md，也不跨层引用选题发现模块。
 */
import { PUBLISH_TASK } from './publish.mjs';
import { SDF_MODE, projectVisualMode, sdfAuthoringNote } from './scene-sdf.mjs';
import { authoringProfilePrompt, contentProfileGuidance, extractBriefMetadata } from './content-profile.mjs';

export { authoringProfilePrompt, contentProfileGuidance } from './content-profile.mjs';

const EXPLANATION = '第一目标是低认知成本的完整理解：先读项目内 `research/sources-pack.md` 或 `materials/` 一手原文（已收录 URL 免重抓），在精炼的 `方案.md`（建议 2,000–4,000 字内）写清受众基线、核心算术/口径反向验算与不分行「## 连贯讲述底稿」，再按完整意群切分 `脚本.md`（6–9 场，常规 14–28 字，因果完整优先，禁主谓半截句号硬切与跨句双重否定）。超出基线的核心概念必须在口播首现处白话讲清，不靠术语表代替，弃用无助理解的实验代号/型号缩写；主体首现说它做了什么或经历什么，用必要例子讲清条件、变化与结果，不只列数字。统计数字说清对象、单位、范围、比较基准与分母，同一预算/比例不重复折算倍率；假设/简化算例明说设定条件，不当实测。方案中关键限定自然融进旁白判断，禁片尾硬挂未知清单或幕后自查腔，封面与标题断言不越出正文边界；分清观察结果、机制假说与干预效果，不跨来源硬拼证据，证据不足收窄结论，价值有限时不强拔重要性。默认不限时长，已有显式上限保留，不设例子或动作配额。\n';
const CRAFT = '口播要像讲给人听：开场前三句落在具体数字、一幕或反差上，选题名留给标题，不在第一句复述；结论和转折可以单独成极短句，观众最可能卡住处直接替他设问再回答；指控/未判决等限定要保留，但不逐句重复“某某说”；数字、名称、引语随讲随带，不让一整场只剩抽象判断；禁用「值得关注/有意思的是/提供解决方案/未来可期」等复读套话与片尾空话，旁白不留 **星号** 或反引号。\n';
const VISUAL = '画面优先同一对象的状态变化，保留位置/编号/颜色参照；曲线近旁直接标名称、单位与必要条件，示意不冒充实测，旁白不反复读标题。纵向堆叠大标题与正文用 VH_LAYOUT.flow/grid 自动推进防盖字；用已有 SVG、transform / opacity 与 VH_FILM.sceneCue，不增加重型 FX / 3D、默认素材搜索或降低画质。\n';

export const TASK_PROMPTS = {
  'edit-copy': '【任务：只生成或修复发布文案，不重做视频】\n' + PUBLISH_TASK + '\n',
  article: '【任务：把一篇现成文章/稿子做成讲解视频】\n' +
    '先读 materials/ 或消息中的原文，沿原文主题、判断与论述顺序写方案与底稿；成稿前反查是否遗漏原文核心前提、关键反证或边界限定，不继承旧题材造型。\n' + EXPLANATION + CRAFT + VISUAL +
    '脚本初稿写完、进分镜前跑 1 次 `script-check` 一次性修完 P0 与真实断链再进分镜（不反复刷检查，复杂多源片按需补跑 `script-review --preflight`）。\n' +
    '按当前工作流推进，不自行增加多版试稿、审核表或诊断循环；发布文案按交付目标补齐。首个可用版本立即给路径并注明实测与未验证范围。\n',
  topic: '【任务：给一个选题，自己调研成文再出片】\n' +
    '先读 `research/sources-pack.md` 一手摘录，仅对缺失关键细节定向补搜；查不到如实说明缺口，不编造来源。立住具体核心判断再写方案底稿与脚本，保留关键事实出处与口径。\n' + EXPLANATION + CRAFT + VISUAL +
    '脚本初稿写完、进分镜前跑 1 次 `script-check` 一次性修完 P0 与真实断链再进分镜（不反复刷检查，复杂多源片按需补跑 `script-review --preflight`）。\n' +
    '阶段由执行器推进，只补失效步骤；不为形式评分、两版试稿或审核手续扣住首个可交付版本。\n',
  edit: '【任务：修改现有片子】\n' +
    '只落实用户要求；改讲述就修旁白及必要对应画面，只改画面不动原稿，只改文案不重做视频。\n' +
    '执行器按真实输入判定最少失效阶段并安全增量；不默认整片重渲、重测、清缓存或重新审核。\n',
  'edit-visual': '【任务：只改画面】\n只修改 scenes.src.js 与 engine.tpl.html，不动 脚本.md / 方案.md。改完 build 并给出静帧路径。\n',
  'edit-script': '【任务：只改讲述】\n只修改 脚本.md（必要时同步 scenes.src.js 里对应的字幕与画面），不动 方案.md。\n',
};

export const TASK_MODES = Object.freeze(Object.keys(TASK_PROMPTS));

/* 派发给 runner 的完整指令：固定规则 + 本轮具体要求 + 用户原话。
 * 用户原话单独一段，不并进规则里——模型需要分清「规矩」和「这次要什么」。
 * 最后一行保持 `用户的指令是：\n<原话>` 的既有约定，不额外加空行：
 * 调用方按这个分隔取值核对真实输入。 */
export function composeTask({
  project,
  repo,
  mode,
  message,
  policyNote = '',
  contentProfile = '',
  checkedAt = 0,
  now = Date.now(),
}) {
  const base = TASK_PROMPTS[mode] || TASK_PROMPTS.edit;
  const includeProfile = ['article', 'topic', 'edit-script'].includes(mode) || Boolean(contentProfile && contentProfile !== 'auto');
  let profileBlock = '';
  if (includeProfile) {
    const meta = extractBriefMetadata(message);
    profileBlock = authoringProfilePrompt({
      explicit: contentProfile,
      checkedAt: checkedAt || meta.checkedAt || 0,
      now,
      text: message,
    });
  }
  return [
    `你在视频项目 \`${project}\` 里干活；仓库根目录是 \`${repo}\`（vh.mjs 在这一层）。`,
    '制作命令统一用 `node vh.mjs <命令> --dir ' + project + '`。',
    policyNote,
    base,
    profileBlock,
    mode !== 'edit-copy' && projectVisualMode(project) === SDF_MODE ? sdfAuthoringNote : '',
    '用户的指令是：\n' + message,
  ].filter(Boolean).join('\n\n');
}
