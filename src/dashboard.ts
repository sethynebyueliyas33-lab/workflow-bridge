import { CAPABILITIES, EXAMPLES, FAQ, ONBOARDING } from "./features.ts";
import type { WorkflowBridge } from "./bridge.ts";

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);

type Item = { cat: string; status: string; title: string; body: string; code?: string; copy?: boolean };

/** 本地工作台：顶部统计卡 + 搜索 + 分类/状态筛选 + 卡片列表，全部真实数据渲染。 */
export function dashboardHtml(bridge: WorkflowBridge): string {
  const stats = bridge.stats();
  const repairs = bridge.listGuardEvents({}).filter((e) => e.ackedAt !== null).slice(-10).reverse();
  const unacked = bridge.listGuardEvents({ unackedOnly: true }).slice(-10).reverse();
  const cards = [
    ["总盘点", stats.tasks.queued + stats.tasks.running + stats.tasks.done + stats.guardEvents.unacked + stats.posts.scheduled, "任务·守护事件·预排帖"],
    ["待处理", stats.tasks.queued + stats.guardEvents.unacked, `排队任务 ${stats.tasks.queued} · 未处理守护 ${stats.guardEvents.unacked}`],
    ["进行中", stats.tasks.running, "正在被 worker 领取执行"],
    ["已完成 / 已发", stats.tasks.done + stats.posts.posted, `完成任务 ${stats.tasks.done} · 已发帖 ${stats.posts.posted}`],
  ].map(([k, v, sub]) => `<div class="card"><span>${k}</span><b>${v}</b><span>${sub}</span></div>`).join("");

  const items: Item[] = [
    ...CAPABILITIES.map((c): Item => ({ cat: "能干的活", status: "直接能用", title: c.title, body: c.plain, code: c.how })),
    ...EXAMPLES.map((e): Item => ({ cat: "示例句", status: "直接能用", title: e.say, body: "照着念，改几个字就能用", code: e.run, copy: true })),
    ...repairs.map((e): Item => ({ cat: "修复记录", status: "已修复", title: e.name, body: `${e.ackedAt ?? ""} · ${e.level}` })),
    ...unacked.map((e): Item => ({ cat: "修复记录", status: "待处理", title: e.name, body: `${e.createdAt} · ${e.level} · 还没确认处理` })),
    ...ONBOARDING.map((o): Item => ({ cat: "三步上手", status: "直接能用", title: `${o.step}. ${o.title}`, body: "照着跑一遍就装好了", code: o.run, copy: true })),
    ...FAQ.map((f): Item => ({ cat: "常见问题", status: "直接能用", title: f.q, body: f.a })),
  ];
  const cats = ["全部", ...new Set(items.map((i) => i.cat))];
  const statuses = ["全部状态", ...new Set(items.map((i) => i.status))];
  const chip = (group: string, label: string, n: number) =>
    `<button class="chip${n === items.length || label.startsWith("全部") ? " on" : ""}" data-group="${group}" data-val="${esc(label)}">${esc(label)} ${n}</button>`;
  const catChips = cats.map((c) => chip("cat", c, c === "全部" ? items.length : items.filter((i) => i.cat === c).length)).join("");
  const statusChips = statuses.map((s) => chip("status", s, s === "全部状态" ? items.length : items.filter((i) => i.status === s).length)).join("");
  const itemHtml = items.map((i) =>
    `<article class="item" data-cat="${esc(i.cat)}" data-status="${esc(i.status)}" data-text="${esc(`${i.title} ${i.body} ${i.code ?? ""}`.toLowerCase())}">
<div class="row"><b>${esc(i.title)}</b><span class="badge">${esc(i.status)}</span></div>
<p>${esc(i.cat)} · ${esc(i.body)}</p>${i.code ? `<code>${esc(i.code)}</code>${i.copy ? `<button onclick="navigator.clipboard.writeText(this.previousSibling.textContent)">复制</button>` : ""}` : ""}</article>`).join("");

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>微信 AI 助手工作台</title>
<style>body{font-family:system-ui,sans-serif;margin:0;padding:20px;background:#111;color:#eee;max-width:860px;margin-inline:auto}h1{font-size:22px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px}.card{background:#1d1d1d;border-radius:14px;padding:16px}
.card b{display:block;font-size:30px;margin:4px 0}.card span{color:#aaa;font-size:13px}
input{width:100%;box-sizing:border-box;padding:13px 16px;border-radius:999px;border:1px solid #333;background:#1d1d1d;color:#eee;font-size:15px;margin:18px 0 12px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0}.chip{border:1px solid #333;background:#1d1d1d;color:#eee;border-radius:999px;padding:8px 14px;cursor:pointer}
.chip.on{background:#0f766e;border-color:#0f766e;color:#fff}
.item{background:#1d1d1d;border-radius:14px;padding:16px;margin:10px 0}.row{display:flex;justify-content:space-between;gap:10px;align-items:center}
.badge{background:#134e4a;color:#5eead4;border-radius:999px;padding:3px 10px;font-size:12px;white-space:nowrap}
.item p{color:#bbb;line-height:1.6}code{background:#222;padding:2px 6px;border-radius:6px;word-break:break-all}button{margin-left:8px}
a{color:#5eead4}</style></head><body>
<h1>微信 AI 助手工作台</h1><p>这是你本机 workflow-bridge 的真实状态，刷新即更新。</p>
<div class="grid">${cards}</div>
<input id="q" type="search" placeholder="搜名称、用途、话术…">
<div class="chips">${catChips}</div><div class="chips">${statusChips}</div>
<p id="count">显示 ${items.length} 项 · 点卡片看详情</p>
${itemHtml}
<p>仓库：<a href="https://github.com/sethynebyueliyas33-lab/workflow-bridge">github.com/sethynebyueliyas33-lab/workflow-bridge</a></p>
<script>
let cat="全部",status="全部状态";
function apply(){const q=document.getElementById("q").value.trim().toLowerCase();let n=0;
document.querySelectorAll(".item").forEach(el=>{const ok=(cat==="全部"||el.dataset.cat===cat)&&(status==="全部状态"||el.dataset.status===status)&&(!q||el.dataset.text.includes(q));el.style.display=ok?"":"none";if(ok)n++});
document.getElementById("count").textContent="显示 "+n+" 项 · 点卡片看详情";}
document.getElementById("q").addEventListener("input",apply);
document.querySelectorAll(".chip").forEach(b=>b.addEventListener("click",()=>{
document.querySelectorAll('.chip[data-group="'+b.dataset.group+'"]').forEach(x=>x.classList.remove("on"));b.classList.add("on");
if(b.dataset.group==="cat")cat=b.dataset.val;else status=b.dataset.val;apply();}));
</script></body></html>`;
}
