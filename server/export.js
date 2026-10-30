// Step ⑥ export: the supplement package the migrator imports into Studio's Ren2Leaf Bridge plugin.
// The agent gets the game's source and reads this package only through the plugin's tools.
//
// One folder:
//   README.md                      the document the agent reads, first thing
//   screens/<key>.png              the screenshots step ② took, referenced from README.md
//   data/*.json                    the machine-readable output of every step
//
// Nothing here scans anything: it only reads what the earlier steps wrote into the work directory.

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { HttpError, readJson } from "./http.js";
import { readDecisions, decisionStats, readChapters, chapterStats, chapterIssues, entryText, readDocument } from "./decisions.js";
import { outline } from "../web/shared/outline.js";
import { KIND_TEXT, labelGraph } from "../web/shared/logic.js";
import { resolveGameDirs } from "./diagnose/index.js";
import { resolvePortraits } from "./portraits.js";
import { pickFolder } from "./capture.js";
import { recompressPng } from "./png.js";

export const PACKAGE_VERSION = 1;

const SKILLS_COMMAND = "npx skills add NarraLeaf/Skills -g";
const AGENT_DOCS = "https://www.narraleaf.com/zh/docs/studio/agent";
// The port skill ships with this tool rather than with NarraLeaf/Skills, which holds make-game only.
const PORT_SKILL_DIR = "skills/narraleaf-port-renpy/";
const MAX_ROWS = 80;
const MAX_SCREENS = 60;
const MAX_ELEMENTS = 30;
// Below this, two identical files are gui bits the Ren'Py template itself ships twice over.
const SMALL_ASSET = 4096;

function readJsonFile(file, fallback = null) {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
        return fallback;
    }
}

/**
 * A folder name taken from the game's own name: the characters no file system accepts are
 * dropped, the rest (Chinese included) is kept, because this folder is handed to somebody.
 */
export function folderName(name, fallback = "game") {
    const s = String(name ?? "")
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f/\\:*?"<>|]+/g, " ")
        .replace(/\s+/g, "-")
        .replace(/^[-.]+|[-.\s]+$/g, "")
        .slice(0, 60);
    return s || fallback;
}

// ---------------------------------------------------------------- markdown helpers

const cell = (v) => String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

function mdTable(headers, rows) {
    if (!rows.length) return "";
    const head = `| ${headers.join(" | ")} |`;
    const rule = `| ${headers.map(() => "---").join(" | ")} |`;
    const body = rows.map((r) => `| ${r.map(cell).join(" | ")} |`);
    return [head, rule, ...body].join("\n");
}

/** Caps a list and says what was left out, pointing at the data file that has all of it. */
function capped(list, limit, where) {
    if (list.length <= limit) return { rows: list, note: "" };
    return { rows: list.slice(0, limit), note: `\n其余 ${list.length - limit} 条见 \`${where}\`\n` };
}

const yesNo = (v) => (v ? "是" : "否");

/**
 * A section the migrator chose not to hand over. The heading stays, so the numbering holds and the
 * silence is visibly deliberate rather than a gap in the scan.
 */
function omitted(heading, what) {
    return `${heading}\n\n迁移者没有把这一节交出来：${what}由你自己读源码判断。\n`;
}

/**
 * Where each step's note from the migrator goes: the section the step fills. The diagnosis feeds
 * several sections, so its note sits in the overview and says which ones it covers.
 */
const STEP_NOTE = {
    diagnose: { section: 2, title: "迁移者的备注（诊断步骤，涉及第 2、4、7、8 节）" },
    speakers: { section: 3, title: "迁移者的备注" },
    flow: { section: 5, title: "迁移者的备注" },
    capture: { section: 6, title: "迁移者的备注" },
};

/**
 * Puts each step's note right under its section heading, as a quote: every line starts with `>`,
 * so nothing the migrator typed can pass for a heading when Bridge cuts the file into sections.
 */
function withStepNotes(md, notes = {}) {
    for (const [step, { section, title }] of Object.entries(STEP_NOTE)) {
        const note = notes[step]?.trim();
        if (!note) continue;
        const quote = [`> **${title}**`, ">", ...note.split(/\r?\n/).map((l) => (l.trim() ? `> ${l.trimEnd()}` : ">")), "", ""].join("\n");
        md = md.replace(new RegExp(`^## ${section}　[^\\n]*\\n\\n`, "m"), (heading) => heading + quote);
    }
    return md;
}

/** Numbers the subsections of one section in the order they are actually written. */
function numbering(section) {
    let n = 0;
    return (title) => `### ${section}.${++n}　${title}`;
}

const SOURCE_EXT = new Set([".rpy", ".rpym", ".py"]);

/**
 * A digest of the scripts this package was built from, so a package and a source tree can be told
 * apart later. Content only: no paths, no timestamps.
 */
export function sourceFingerprint(gamePath) {
    try {
        const { game } = resolveGameDirs(gamePath);
        const hash = crypto.createHash("sha256");
        let files = 0;
        let bytes = 0;
        const walk = (dir) => {
            for (const d of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
                if (d.name.startsWith(".")) continue;
                const full = path.join(dir, d.name);
                if (d.isDirectory()) {
                    if (d.name !== "cache" && d.name !== "saves" && d.name !== "__pycache__") walk(full);
                } else if (d.isFile() && SOURCE_EXT.has(path.extname(d.name).toLowerCase())) {
                    const buf = fs.readFileSync(full);
                    hash.update(path.relative(game, full).split(path.sep).join("/"));
                    hash.update(buf);
                    files++;
                    bytes += buf.length;
                }
            }
        };
        walk(game);
        return { files, bytes, digest: hash.digest("hex").slice(0, 16) };
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------- the document

function headerSection(game, inventory, fingerprint, skip = {}) {
    const left = (step, text) => (skip[step] ? `${text}（迁移者留给你判断，本节没有内容）` : text);
    const info = inventory?.game ?? {};
    const r = info.resolution;
    return [
        `# ${info.name || game.name} → NarraLeaf 迁移补充包`,
        "",
        "这份文件由 Ren2Leaf 生成。迁移者把它导入 NarraLeaf Studio 的 Ren2Leaf Bridge 插件，Agent 通过插件的工具读它；",
        "Ren'Py 游戏源码另外交给 Agent。它记录原作里有什么、迁移者定了什么，是源码里看不出来、或者要人来定的那部分。",
        "",
        "## 0　硬性要求",
        "",
        "1. 这份补充包只通过 Ren2Leaf Bridge 读，不要另找补充包文件夹：",
        "",
        "   - `pack_section` 读本文的一节；",
        "   - `pack_query` 查完整扫描结果，文中写「其余见 `data/inventory.json`」的长表从这里查；",
        "   - `pack_screen` 读一张截图的元素坐标，`pack_image` 看文中引用的图片（截图、切图、角色图）。",
        "",
        `   迁移方法见 Ren'Py 移植 skill \`narraleaf-port-renpy\`（Ren2Leaf 仓库 \`${PORT_SKILL_DIR}\`），`,
        `   它建立在 NarraLeaf Skills（\`${SKILLS_COMMAND}\`）之上。两者有一个没装，先请迁移者装好再动手。`,
        "",
        "2. **这份文件是路牌，不是方案。** 它只说明原作的事实和迁移者的决定；具体怎么迁移由你判断，",
        "   不要被本文的措辞带着走。文中出现的任何 NarraLeaf 写法都只是参考，以 skill 和 Studio 的",
        "   `story_command` 目录为准。",
        "",
        "3. 角色一节只说明**迁移者的分组意图**；是否创建角色、怎么创建，由你决定。",
        "",
        "4. 迁移者明确保证过的事（哪个文件属于哪一章之类）照做，其余都是线索。",
        "",
        "5. 每张表都标了这一列是谁说的：**迁移者**（人确认过）、**扫描**（静态读出来的事实）、",
        "   **引擎**（截图时从运行中的游戏取的）。三者冲突时，以源码为准。",
        "",
        "6. 有的节开头引用了一段「迁移者的备注」，是迁移者对这一部分的交代。读那一节时先看它；",
        "   和第 4 条一样，迁移者明确要求的照做，其余当线索。",
        "",
        "## 1　这份文件说了什么",
        "",
        mdTable(["节", "内容"], [
            ["2", "游戏规格：分辨率、引擎版本、源码完整度"],
            ["3", left("speakers", "说话人：每个 Character 变量的证据，和迁移者的分类")],
            ["4", left("diagnose", "Python 逻辑：每一处 `$`、python 块、非字面量的 define/default")],
            ["5", left("flow", "流程与章节：迁移者定的 Studio 章节与场景，以及 label 图、菜单、结局")],
            ["6", left("capture", "界面截图：游戏实际跑出来的画面和元素坐标")],
            ["7", left("diagnose", "文本与演出：文字标签、插值、转场、transform、成就、persistent")],
            ["8", left("diagnose", "资产：引用不到的文件、格式不符、重复素材、要离线处理的素材")],
            ["9", "静态扫描确定不了的，以及本工具没有检查的"],
            ["10", "这份包里的文件"],
        ]),
        "",
        "本文件里所有 `文件:行号` 都相对游戏的 `game/` 目录。",
        "",
        "## 2　游戏概况",
        "",
        mdTable(["项", "值"], [
            ["游戏名", info.name || game.name],
            ["版本", info.version || "未知"],
            ["分辨率", r ? `${r.width}×${r.height}（${r.aspectRatio}${r.is16x9 ? "" : "，不是 16:9"}）` : "未知"],
            ["引擎版本", inventory?.source?.engineVersion ? `Ren'Py ${inventory.source.engineVersion.version}` : "未知"],
            ["建议 SDK", inventory?.source?.sdkRecommendation ? `Ren'Py ${inventory.source.sdkRecommendation.exactVersion || inventory.source.sdkRecommendation.major}（把握：${inventory.source.sdkRecommendation.confidence}）` : "未知"],
            ["源码状态", {
                source: "源码完整",
                partialSource: "部分缺少源码",
                compiledOnly: "只有 .rpyc，需要先反编译",
                archivedOnly: "只有 .rpa，需要先解包",
                empty: "没有脚本",
            }[inventory?.source?.status] || "未知"],
            ["脚本文件", inventory?.source?.files ? `.rpy ${inventory.source.files.rpy}，.py ${inventory.source.files.py}，.rpyc ${inventory.source.files.rpyc}，.rpa ${inventory.source.files.rpa}` : "未知"],
            ["扫描时间", inventory?.generatedAt || "未扫描"],
            ["扫描器版本", inventory?.scanner ? `${inventory.scanner.name} ${inventory.scanner.version}（inventory v${inventory.schemaVersion}）` : "未知"],
            ["源码指纹", fingerprint ? `sha256:${fingerprint.digest}（${fingerprint.files} 个脚本，${Math.round(fingerprint.bytes / 1024)} KB）` : "没算出来"],
        ]),
        "",
        "源码指纹是生成这份包时 `game/` 下所有 `.rpy`/`.rpym`/`.py` 的内容摘要。手上的源码和它对不上，说明这份包和源码不是同一个版本。",
        "",
    ].join("\n");
}

const NPC_GROUP = "NPC / 别名";

function speakersSection(speakers, decisions, portraits, skip) {
    if (skip) return omitted("## 3　说话人", "原作有哪些 Character 变量、谁是谁、怎么分组，");
    if (!speakers) return "## 3　说话人\n\n这份扫描结果里没有说话人数据，回 Ren2Leaf 重新诊断一次就有了。\n";
    const answers = decisions?.speakers ?? {};
    const s = speakers.summary;
    const byVariable = new Map(speakers.speakers.map((x) => [x.variable, x]));
    const nameOf = (v) => answers[v]?.name || byVariable.get(v)?.displayName || v;
    const roleIs = (id) => speakers.speakers.filter((x) => answers[x.variable]?.role === id);
    const mergedInto = (v) => speakers.speakers.filter((x) => answers[x.variable]?.mergeInto === v);
    const picture = (x) => {
        const pic = portraits.get(x.variable);
        return pic ? `![${nameOf(x.variable)}](characters/${x.variable}${path.extname(pic.file)})` : "—";
    };
    const mergedCell = (x) => mergedInto(x.variable).map((m) => {
        const tag = m.spriteTags?.[0]?.tag ?? m.image;
        return `${m.variable}×${m.lines}${tag && tag !== m.variable ? `（立绘 ${tag}）` : ""}`;
    }).join("、") || "—";
    const totalLines = (x) => x.lines + mergedInto(x.variable).reduce((n, m) => n + m.lines, 0);

    const h = numbering(3);
    const flagText = (x) => x.flags.map((f) => f.message).join("；");
    const voiceCell = (x) => x.voiceDirs.map((v) => `${v.dir} ${v.from ?? "?"}–${v.to ?? "?"}×${v.lines}`).join("，") || "无";
    const out = ["## 3　说话人", ""];
    out.push(`共 ${s.speakers} 个 Character 变量，${s.withLines} 个有台词；台词 ${s.spokenLines} 句，旁白 ${s.narratorLines} 句，带配音 ${s.voicedLines} 句。`, "");
    const av = speakers.autoVoice;
    if (av) {
        const setting = av.pattern ? `\`config.auto_voice = "${av.pattern}"\`` : `\`config.auto_voice\`（值不是字面量：\`${av.expression ?? "?"}\`）`;
        out.push(`⚠️ 原作设了 ${setting}（${av.file}:${av.line}）：台词上不写 \`voice\` 语句，Ren'Py 按每句的翻译标识自动找配音文件，所以上面「带配音」只数了写明 \`voice\` 的句子，不是全部。`, "");
        if (av.pattern?.includes("{id}")) {
            out.push(`扫描照 Ren'Py 8 的规则算了每句的标识（所在 label 加 \`_\` 加 \`Say.get_code()\` 的 md5 前 8 位，重复的再加 \`_1\`、\`_2\`）：${av.lines} 句里 **${av.voiced} 句找得到配音文件**。菜单里不带说话人的那句提示是菜单的一部分，不算台词，没有配音。`, "");
            if (av.checked) {
                const off = av.lines - av.checked.found;
                out.push(`拿游戏自带的 \`${av.checked.folder}/\` 核对：算出的标识有 ${av.checked.found} 个在里面（它一共 ${av.checked.identifiers} 个）。${off
                    ? `另外 ${off} 句对不上，多半是台词前面紧挨着 \`nvl clear\` 这类语句，而游戏是用旧版 Ren'Py 做的：旧版把这些语句也算进标识。`
                    : "全部对得上。"}`, "");
            }
            const missing = av.entries.filter((x) => !x.exists);
            if (!av.voiced && missing.length) {
                out.push(`一个配音文件都找不到：先看 \`${av.pattern}\` 指的文件夹在不在、是不是打进了 .rpa。按规则该有的文件名是这样的：`, "");
                out.push(mdTable(["原句", "算出的标识", "该有的配音文件"], missing.slice(0, 5).map((x) => [`${x.file}:${x.line}`, x.id, x.voice])), "");
            } else if (missing.length) {
                const { rows, note } = capped(missing.map((x) => [`${x.file}:${x.line}`, x.id, x.voice]), MAX_ROWS, "data/inventory.json");
                out.push(`找不到配音文件的 ${missing.length} 句（可能本来就没录，也可能是上面说的旧版标识）：`, "");
                out.push(mdTable(["原句", "算出的标识", "该有的配音文件"], rows), note);
            } else {
                out.push("前几句是这样对上的：", "");
                out.push(mdTable(["原句", "标识", "配音文件"], av.entries.slice(0, 5).map((x) => [`${x.file}:${x.line}`, x.id, x.voice])), "");
            }
        } else {
            out.push("值不是带 `{id}` 的字面量，配音文件名要按源码里的规则自己算。", "");
        }
    }
    out.push("迁移者把每个变量分成了四类，意思如下：", "");
    out.push(mdTable(["类别", "迁移者的意思", "在 Studio 里怎么落地"], [
        ["主要角色", "主角，直接列在角色面板里", "`character_upsert` 建角色，**不带 `group`**；有立绘的配立绘（分层立绘用 `character_layered_set`）"],
        ["POV 角色", "主角，玩家视角", "同上，也不带 `group`；名字框随章节变的，按原作每段的名字写"],
        [NPC_GROUP, "次要角色，收进一个分组", `\`character_upsert\` 建角色，带 \`group: "${NPC_GROUP}"\`，名字按下表`],
        ["临时角色", "迁移者认为不需要独立角色（多为无立绘的过场人物）", "不建角色，台词写成一次性说话人；有配音的照常链接"],
    ]), "");
    out.push("另有一类「交给 Agent 判断」：迁移者看过证据仍定不下来，写了备注说明看到了什么、拿不准什么，由你读源码后归入上面四类之一。", "");
    out.push(`Studio 的角色面板按分组列角色，\`character_upsert\` 的 \`group\` 按名字归组，组不存在就新建；不带 \`group\` 时角色**留在原来的组**，传 \`group: null\` 才把它拿出来，直接列在面板上。迁移者定的是：**主要角色和 POV 角色都不分组**，直接列在外面；只有「${NPC_GROUP}」这一类收进同名分组。不要给主角另建「主角」之类的组。「${NPC_GROUP}」的角色照建，只是不必像主角那样准备立绘和差分。`, "");

    const main = roleIs("main");
    const pov = roleIs("pov");
    if (main.length || pov.length) {
        out.push(h("主要角色"), "");
        out.push(mdTable(["角色", "变量", "原显示名", "台词", "合并进来的变量", "立绘", "POV", "备注"],
            [...main, ...pov].map((x) => {
                const a = answers[x.variable];
                const merged = mergedInto(x.variable);
                return [
                    a.name || x.displayName || x.variable, x.variable, x.displayName ?? x.nameExpression ?? "（无）",
                    merged.length ? `${totalLines(x)}（本体 ${x.lines}）` : x.lines,
                    mergedCell(x), picture(x), a.role === "pov" ? "是" : "", a.note || "",
                ];
            })), "");
        if ([...main, ...pov].some((x) => mergedInto(x.variable).length)) {
            out.push("「合并进来的变量」在原作里是同一个人的另一套立绘（换装、Q 版、另一条线的造型），显示名相同：Ren'Py 一个 Character 只能绑一个侧像 tag，立绘换了 tag 作者就复制了一个 Character。迁移者已确认它们是同一个人。", "");
        }
        if (pov.length) out.push(`POV 角色是玩家的视角（${pov.map((x) => nameOf(x.variable)).join("、")}）；原作的名字框可能随章节变。`, "");
    }

    const npc = roleIs("npc");
    if (npc.length) {
        out.push(h(NPC_GROUP), "");
        out.push(`次要角色：照 \`character_upsert\` 建出来，带 \`group: "${NPC_GROUP}"\`。`, "");
        out.push(mdTable(["角色（迁移者）", "变量", "原名字框（扫描）", "台词", "配音（扫描）", "合并进来的变量", "备注"],
            npc.map((x) => {
                const a = answers[x.variable];
                return [
                    a.name || x.displayName || x.variable, x.variable,
                    x.displayName === "" ? "（空字符串）" : x.displayName ?? x.nameExpression ?? "（无）",
                    mergedInto(x.variable).length ? `${totalLines(x)}（本体 ${x.lines}）` : x.lines,
                    voiceCell(x), mergedCell(x), a.note || "",
                ];
            })), "");
        out.push("这一组里可能有同一个人换了名字框的变量（没报出身份时的「？？？」之类）；配音取号见本节后面的「配音目录与取号」。", "");
    }

    const temp = roleIs("temp");
    if (temp.length) {
        out.push(h("临时角色"), "");
        out.push("迁移者认为这些不需要独立角色：台词写成 `名字: 台词` 的一次性说话人。", "");
        const { rows, note } = capped(temp.map((x) => [
            answers[x.variable]?.name || x.displayName || x.variable, x.variable, x.lines, voiceCell(x), answers[x.variable]?.note || "",
        ]), MAX_ROWS, "data/speakers.json");
        out.push(mdTable(["名字", "变量", "台词", "配音（扫描）", "备注"], rows), note, "");
        if (temp.some((x) => x.voiced)) {
            out.push("其中有带配音的：一次性说话人的台词照样能链接配音（Studio 1.8.0 起），配音表、录音文件名和 `voice_status` 的统计用的都是这个名字，`voice_list {character}` 也认这个名字，链接方法和其他台词一样。只是它没有角色，所以没有自己的配音音量和声优信息；需要这两样的话，请迁移者决定要不要建角色（不需要立绘）。", "");
        }
    }

    const agent = roleIs("agent");
    if (agent.length) {
        out.push(h("交给你判断的"), "");
        out.push("迁移者看过下面的证据仍定不下来，把分类交给了你。先读迁移者的备注，再到源码里看这些变量在哪说话、和谁共用配音取号，归入上面四类之一，照那一类的做法落地。每个的结论和理由写进 Bridge 的日志，迁移者回头要核对。", "");
        out.push(mdTable(["变量", "原名字框（扫描）", "台词", "配音（扫描）", "立绘 tag（扫描）", "立绘", "扫描看到的", "迁移者的备注"],
            agent.map((x) => [
                x.variable, x.displayName === "" ? "（空字符串）" : x.displayName ?? x.nameExpression ?? "（无）",
                mergedInto(x.variable).length ? `${totalLines(x)}（本体 ${x.lines}）` : x.lines,
                voiceCell(x), x.spriteTags.slice(0, 3).map((t) => t.tag).join("，") || "—", picture(x), flagText(x) || "—",
                answers[x.variable]?.note || "",
            ])), "");
        if (agent.some((x) => mergedInto(x.variable).length)) {
            out.push(`有同名变量并进来的（见「台词」一列），迁移者已确认它们是同一个人，合并进来的变量：${agent.filter((x) => mergedInto(x.variable).length).map((x) => `${x.variable} ← ${mergedCell(x)}`).join("；")}。`, "");
        }
    }

    const undecided = speakers.speakers.filter((x) => x.lines && !answers[x.variable]?.role && !answers[x.variable]?.mergeInto);
    const removed = roleIs("removed");
    if (undecided.length) {
        out.push(h("迁移者没分类的"), "");
        out.push("这些没有人确认过，下面是扫描到的证据。", "");
        const { rows, note } = capped(undecided.map((x) => [
            x.variable, x.displayName ?? x.nameExpression ?? "（无）", x.lines,
            x.voiceDirs.map((v) => `${v.dir} ${v.from ?? "?"}–${v.to ?? "?"}×${v.lines}`).join("，") || "无配音",
            x.spriteTags.slice(0, 3).map((t) => t.tag).join("，") || "—",
            x.flags.map((f) => f.message).join("；"),
        ]), MAX_ROWS, "data/inventory.json");
        out.push(mdTable(["变量", "显示名", "台词", "配音目录", "立绘 tag", "扫描看到的"], rows), note, "");
    }

    if (removed.length) {
        out.push(h("迁移者拿掉的"), "");
        out.push("迁移者把这些从名单里拿掉了（调试用的、根本不出场的之类）。扫描看到的东西照原样列在这里。", "");
        out.push(mdTable(["变量", "原名字框（扫描）", "台词", "配音（扫描）", "扫描看到的"],
            removed.slice(0, MAX_ROWS).map((x) => [
                x.variable, x.displayName === "" ? "（空字符串）" : x.displayName ?? "（无）", x.lines, voiceCell(x), flagText(x),
            ])), "");
    }

    const narratorStyle = speakers.speakers.filter((x) => x.flags.some((f) => f.kind === "narratorStyle"));
    if (narratorStyle.length) {
        out.push(h("名字框是空的变量"), "");
        out.push('这些变量是 `Character("")`：名字框存在但里面没有字，原作用它做一种文本样式（黑底居中、内心独白之类），不是一个人。带配音的行说明有角色在这个样式下说话，配音目录指向的就是那个角色。', "");
        out.push(mdTable(["变量", "台词", "配音（扫描）", "迁移者的分类", "出现在"],
            narratorStyle.slice(0, MAX_ROWS).map((x) => [
                x.variable, x.lines, voiceCell(x),
                { main: "主要角色", pov: "POV 角色", npc: NPC_GROUP, temp: "临时角色", agent: "交给 Agent 判断", removed: "拿掉了" }[answers[x.variable]?.role] ?? "没分类",
                x.files.slice(0, 3).map((f) => `${f.file}×${f.lines}`).join("，"),
            ])), "");
    }

    if (speakers.voiceDirs.length) {
        out.push(h("配音目录与取号"), "");
        out.push("取号是配音文件名里的序号。一位声优的取号通常是贯穿全作的一条连号，几个变量分着用同一条连号，说明是同一个人换了名字框。", "");
        out.push(mdTable(["目录", "台词", "说出它的变量（取号范围）"],
            speakers.voiceDirs.slice(0, MAX_ROWS).map((d) => [
                d.dir, d.lines,
                d.variables.map((v) => `${v.variable} ${v.from ?? "?"}–${v.to ?? "?"}（${v.lines} 句）`).join("，"),
            ])), "");
    }

    if (speakers.inlineSpeakers.length) {
        out.push(h("一次性说话人"), "");
        out.push("源码里写成 `\"名字\" \"台词\"` 的行，没有对应的 Character 变量。", "");
        out.push(mdTable(["名字", "台词数", "出现在"],
            speakers.inlineSpeakers.slice(0, MAX_ROWS).map((x) => [x.name, x.lines, x.files.map((f) => f.file).join("，")])), "");
    }
    return `${out.join("\n")}\n`;
}

function pythonSection(python, skip) {
    if (skip) return omitted("## 4　Python 逻辑", "每一处 `$`、python 块和 define/default 做了什么，");
    if (!python) return "## 4　Python 逻辑\n\n这份扫描结果里没有 Python 数据，回 Ren2Leaf 重新诊断一次就有了。\n";
    const s = python.summary;
    const h = numbering(4);
    const out = ["## 4　Python 逻辑", ""];
    out.push(`共 ${s.total} 条。其中字面量赋值 ${s.autoConvertible} 条，映射表里有的 API ${(python.apiUsage ?? []).reduce((n, a) => n + a.count, 0)} 处，没有现成对应的 ${s.needsAgent} 条，静态确定不了的 ${s.unresolvable} 条，界面与选项配置 ${s.configuration} 条，函数或类内部的名字 ${s.localAssigns ?? 0} 条。`, "");
    out.push("只有 label 里的 `$` 行、顶层 python 块和 `default`/`define` 会动到故事状态。函数体和类体里的名字是局部的，下面按函数折叠，不按行列。", "");

    if (python.hooks?.length) {
        out.push(h("会改写每一处演出的全局钩子"), "");
        out.push("Ren'Py 在每条语句背后调用这些钩子，所以画面上出现的东西可能和剧本写的不一样。**这一节要先看**：漏掉一个钩子，后面每一处相关的立绘都是错的。", "");
        out.push(mdTable(["钩子", "位置", "影响的 tag", "实现", "它读的 persistent", "原文"],
            python.hooks.map((k) => [
                `\`${k.hook}\``, `${k.file}:${k.line}`,
                k.everyTag ? "所有 tag" : k.tags.length ? k.tags.join("、") : "—",
                k.functions.map((f) => `${f.name}（${f.file}:${f.line}）`).join("、") || "—",
                k.persistentReads.map((v) => `\`${v}\``).join("、") || "—",
                k.expression,
            ])), "");
        const adjust = python.hooks.filter((k) => k.hook === "config.adjust_attributes");
        if (adjust.length) {
            const tags = adjust.flatMap((k) => (k.everyTag ? ["所有 tag"] : k.tags));
            out.push(`⚠️ \`config.adjust_attributes\` 会在每次 \`show\` 时重写属性（这里影响 ${tags.join("、") || "未知的 tag"}）。`
                + "剧本里写 `show <tag> happy` 不等于屏幕上就是 `happy`：属性会按钩子读到的值换掉。"
                + "NarraLeaf 没有对应机制，要么在每次登场后补一段按变量分支的 `/if`，要么把变体做成不同的立绘层。", "");
        }
    }

    if (python.galleries?.length) {
        out.push(h("画廊目录"), "");
        out.push(`原作用 Ren'Py 的 Gallery 插件做了 ${python.galleries.length} 组、${python.summary.galleryImages ?? 0} 张。每组一个按钮，按钮下面是这组的差分。\`unlock_image\` 同时登记图像和解锁条件（看过这张图才解锁），所以这种写法的图会同时出现在「图像」和「解锁判定用的图」两列。`, "");
        const { rows, note } = capped(python.galleries.map((g) => [
            g.button || "—", g.images.length, (g.images.slice(0, 8).join("、") + (g.images.length > 8 ? "…" : "")) || "—",
            g.unlocks.join("、") || "—", g.conditions.join("、") || "—", `${g.file}:${g.line}`,
        ]), MAX_ROWS, "data/inventory.json");
        out.push(mdTable(["按钮", "张数", "图像", "解锁判定用的图", "解锁条件", "位置"], rows), note, "");
    }

    const auto = python.entries.filter((e) => e.category === "autoSet");
    if (auto.length) {
        out.push(h("字面量赋值"), "");
        out.push("值是字面量，没有表达式。", "");
        const { rows, note } = capped(auto.map((e) => [`${e.file}:${e.line}`, e.label || "—", e.snippet, e.suggestion]), MAX_ROWS, "data/inventory.json");
        out.push(mdTable(["位置", "label", "原文", "映射表里的写法"], rows), note, "");
    }

    if (python.apiUsage?.length) {
        out.push(h("用到的 Ren'Py API"), "");
        out.push("「映射表里的写法」来自移植 skill 的 `statement-mapping.md`，只作参考。", "");
        out.push(mdTable(["API", "次数", "映射表里的写法", "说明"],
            python.apiUsage.map((a) => [a.api, a.count, a.target || "—", a.note || ""])), "");
    }

    const needsAll = python.entries.filter((e) => e.category === "needsAgent" || e.category === "unresolvable");
    const needs = needsAll.filter((e) => !e.nested);
    const inBodies = needsAll.filter((e) => e.nested);
    if (needs.length) {
        out.push(h("映射表里没有现成对应的"), "");
        if (inBodies.length) out.push(`另有 ${inBodies.length} 条在函数或类的内部，不在这张表里；它们按函数列在后面。`, "");
        const { rows, note } = capped(needs.map((e) => [
            `${e.file}:${e.line}`, e.label || "—", e.snippet, e.suggestion || "—", e.reason || "",
        ]), MAX_ROWS, "data/inventory.json");
        out.push(mdTable(["位置", "label", "原文", "映射表里的写法", "扫描看到的"], rows), note, "");
    }

    if (python.customStatements?.length) {
        out.push(h("自定义语句"), "");
        out.push("`renpy.register_statement` 注册的语句，Ren'Py 之外没有对应写法，每一处用法都要单独决定。", "");
        out.push(mdTable(["语句", "定义", "用了几处", "示例位置"],
            python.customStatements.map((c) => [c.name || "（名字不是字面量）", `${c.file}:${c.line}`, c.usageCount ?? 0, (c.usages ?? []).slice(0, 3).map((u) => `${u.file}:${u.line}`).join("，")])), "");
    }

    if (python.functions?.length) {
        out.push(h("游戏自己的函数"), "");
        out.push("「包的是」一列是函数体里唯一那个已知 API：这种函数的每一处调用，和直接调用那个 API 是一回事。", "");
        const { rows, note } = capped(python.functions.map((f) => [
            f.name, `${f.file}:${f.line}`, f.calls, f.bodyLines ?? 0, f.wraps || "—",
            (f.apis ?? []).join("、") || "—",
        ]), MAX_ROWS, "data/inventory.json");
        out.push(mdTable(["函数", "定义", "调用次数", "函数体行数", "包的是", "体内用到的 API"], rows), note, "");
    }

    if (python.unknownStatements?.length) {
        out.push(h("扫描器没认出来的语句"), "");
        out.push("扫描器没有识别这些语句的开头。可能是别处注册的自定义语句，也可能是扫描器的漏洞。", "");
        out.push(mdTable(["开头", "处数", "示例"],
            python.unknownStatements.slice(0, MAX_ROWS).map((u) => [u.word, u.count, u.sites.slice(0, 2).map((x) => `${x.file}:${x.line}`).join("，")])), "");
    }

    if (python.variables?.length) {
        out.push(h("变量"), "");
        out.push("原作用 `default` 声明的是会变的量，`define` 的多半是常量。不在这张表里的：角色、位置、转场这类 `define`（值是 `Character(…)`、`Transform(…)` 之类）；值是素材路径的 `define`（在第 8 节）；只有界面读写的名字（下面单列）。", "");
        const { rows, note } = capped(python.variables.map((v) => [v.name, v.declaredBy, `${v.file}:${v.line}`, v.writes]), MAX_ROWS, "data/inventory.json");
        out.push(mdTable(["变量", "来自", "首次出现", "写入次数"], rows), note, "");
        if (python.interfaceVariables?.length) {
            out.push(`只有界面用到、剧本里没有读写的 ${python.interfaceVariables.length} 个名字（界面运行时的缓存、临时状态之类，不是故事变量）：${python.interfaceVariables.slice(0, 30).map((v) => `\`${v.name}\`（${v.file}:${v.line}）`).join("、")}${python.interfaceVariables.length > 30 ? " …" : ""}`, "");
        }
        if (python.notVariables?.length) {
            out.push(`从这张表里剔掉的 ${python.notVariables.length} 个名字（它们是角色、图像或转场的定义）：${python.notVariables.slice(0, 40).map((v) => `\`${v.name}\`${v.constructor ? `（${v.constructor}）` : ""}`).join("、")}${python.notVariables.length > 40 ? " …" : ""}`, "");
        }
    }

    if (python.persistent?.length) {
        out.push(h("persistent 变量"), "");
        out.push("`persistent.*` 跨存档保留：原作用它记周目、画廊、成就这类状态。走不到的分支常常是被它挡住的。", "");
        out.push(mdTable(["变量", "来自", "初值", "首次出现", "写入次数"],
            python.persistent.slice(0, MAX_ROWS).map((v) => [
                v.name, v.declaredBy ?? "赋值", v.hasInitial ? JSON.stringify(v.value) : "—", v.file ? `${v.file}:${v.line}` : "—", v.writes,
            ])), "");
    }

    if (inBodies.length) {
        out.push(h("函数与类内部"), "");
        out.push("这些行在函数体或类体里（解密器、音量函数、文字速度预览这类运行时设施居多），按定义它们的地方折叠。", "");
        const byFunc = new Map();
        for (const e of inBodies) {
            const key = `${e.file}::${e.func ?? e.inClass ?? "—"}`;
            const row = byFunc.get(key) ?? { file: e.file, func: e.func ?? e.inClass ?? "—", lines: 0, from: e.line, to: e.line };
            row.lines++;
            row.from = Math.min(row.from, e.line);
            row.to = Math.max(row.to, e.line);
            byFunc.set(key, row);
        }
        const rows = [...byFunc.values()].sort((a, b) => b.lines - a.lines).slice(0, MAX_ROWS)
            .map((r) => [r.func, r.file, `${r.from}–${r.to}`, r.lines]);
        out.push(mdTable(["函数或类", "文件", "行", "条数"], rows), "");
    }
    return `${out.join("\n")}\n`;
}

/** What the migrator's split means, said to the agent. */
const SPLIT_TEXT = {
    chapters: {
        false: "**章节：不拆分。** 只有一个章节，全部场景都放在这一章里。",
        true: "**章节：拆分。** 按下表一行一个章节，顺序就是表里的顺序。",
        null: "**章节：迁移者没有选。** 下表是迁移者分好的组，照它建章节。",
    },
    scenes: {
        false: "**场景：不拆分。** 一个章节的剧本合并成**一个**场景：这一章的文件按表里的顺序写进这一个场景，原作的 label 在场景里写成 `/label`，不再各自成场景。",
        true: "**场景：按 label 拆分。** 一个 label 一个场景，按文件顺序、文件里的行号顺序排；场景名就是原作的 label 名，原样照抄（不翻译、不改写），不写 `#description`。局部 label（名字里带 `.` 的）留在所属 label 的场景里写成 `/label`；引擎自己进的 label（`splashscreen`、`main_menu`、`after_load` 之类）不建场景。label 之间的 `jump` 和顺序进入下一个 label，改成跳到对应的场景。",
        null: "**场景：迁移者没有选。** 按 Skill 的默认做法分场景。",
    },
};

/** Section 5 when the migrator hands the chapters and scenes to the agent. */
function delegated() {
    return [
        "**章节和场景：迁移者委托你判断。** 迁移者的原话是「我自己都不知道当时怎么配置的分支，帮帮我理解并优化吧，Agent先生！」——原作的分支是怎么搭的，迁移者自己也说不清，所以这一节没有分组，结构由你来定。",
        "",
        "1. **先读懂。** 从 `.rpy` 源码和下面的「剧本逻辑」表（就是 Ren2Leaf 里给迁移者看的那张逻辑图，同一份数据）推断游戏是怎么走的：主线在哪，分支在哪里分开、在哪里汇合，结局在哪，哪些 label 是被 `call` 进来又回去的子流程，哪些路线要二周目才走得到。表里只有静态看得出的跳转，`jump expression` 这类动态跳转要回源码看。",
        "2. **再定结构。** Studio 的章节、场景怎么分由你决定，移植时可以调整原作的结构：把只是互相跳来跳去的碎 label 合进一个场景，把太长的 label 在 `scene` 处拆开（不要拆在 `menu` 里），把散在几个文件里的同一段剧情放到一起，去掉只为中转而存在的空 label。前提是**玩家玩到的东西不变**：每条路线的台词顺序、选项和条件、变量赋值、结局都和原作一致。",
        "3. **名字由你起。** 章节名、场景名按内容起短名；一个场景正好对应原作一个 label 时，用 label 名，方便对照。",
        "4. **每个场景的 `#description` 必须写两件事**（多行用 JSON 字符串）：",
        "   - 来源：这个场景来自哪个（些）`.rpy` 文件，带 label 名和行号范围；",
        "   - 改了什么：结构上做了什么调整、为什么（和哪些 label 合并、从哪里拆开、去掉了哪个中转 label）。原样搬过来没动的，写「结构未调整」。",
        "",
        "   比如 `#description \"来源：a.rpy 的 day1（12–240）、day1_after（241–260）\\n结构：day1_after 只是 day1 结尾的中转，合进同一场景\"`。",
        "5. `#background` **每个场景都要写**：原作这一段开场时屏幕上的背景，一般是第一句 `scene` 的图；开场是黑屏或纯色就写 `#background none`。",
        "6. 含 `start` 的那段剧情所在的场景是入口，用 `scene_set_entry` 设好。故事里已有的那一章做第一章（`chapter_rename` 改名），后面的章节用 `scene_create` 的 `chapter` 和 `after` 新建。",
        "7. 定下结构后、动手写场景前，先把推断出的分支结构和打算做的调整讲给迁移者听；交付时再说一次实际改了什么。",
        "",
    ];
}

function chaptersSection(flow, plan, skip) {
    if (skip) return omitted("## 5　流程与章节", "剧本怎么分章、label 怎么跳、哪里是结局，");
    // `files` arrived with the chapter step; an inventory from before it is too old to use here.
    if (!flow?.files) return "## 5　流程与章节\n\n这份扫描结果里没有流程数据，回 Ren2Leaf 重新诊断一次就有了。\n";
    const s = flow.summary;
    const h = numbering(5);
    const out = ["## 5　流程与章节", ""];
    const split = plan?.split ?? { chapters: null, scenes: null, agent: false };
    const tree = outline(plan, flow.files);
    out.push("Studio 的层级是**故事 → 章节 → 场景**，整部游戏是**一个**故事：不要为每个文件各建一个故事——存读档和「继续游戏」都认故事，拆开会出问题。下面说的章节、场景都是 Studio 里的。", "");
    const planned = plan?.chapters ?? [];
    const assigned = new Set(planned.flatMap((c) => c.files));
    if (split.agent) {
        out.push(...delegated());
    } else {
        out.push(SPLIT_TEXT.chapters[split.chapters], "", SPLIT_TEXT.scenes[split.scenes], "");
        out.push("名字和描述是迁移者的话，照抄，不改写；没填的不要按内容自己起：", "");
        out.push("- 章节名：「章节名」一列。故事里已有的那一章做第一章（`chapter_rename` 改成这里的名字）；后面的章节用 `scene_create` 的 `chapter` 和 `after`（上一章最后一个场景）新建。没填的用 Studio 新建章节的默认名 `New Chapter`。`scene_create` 按名字认章节，同名的会被认成已有那一章，所以几章都叫 `New Chapter` 时，先用临时名建出来，再按 id `chapter_rename` 成 `New Chapter`。");
        if (split.scenes !== true) {
            out.push("- 场景名：「场景名」一列。没填的用 Studio 默认的 `New Scene`；有几个都叫 `New Scene` 时，之后按 `scene_create` 返回的 id 指认场景，不靠名字。");
        }
        out.push("- 每个场景的表头（`story_apply` 的 `#background` 和 `#description`，写法看 NarraLeaf Studio 的 Skill）：");
        out.push("  - `#background` **每个场景都要写**：原作这一段开场时屏幕上的背景，一般是第一句 `scene` 的图；开场是黑屏或纯色就写 `#background none`。");
        out.push(split.scenes === true
            ? "  - `#description` 不写：按 label 拆的场景迁移者没有写描述。"
            : "  - `#description` **只写迁移者填的「场景描述」**，原样照抄。没填就不写这一行，不要自己总结剧情补上。", "");
        out.push("带 ★ 的是入口场景（含 `start` 的那个），用 `scene_set_entry` 设好。", "");

        if (planned.length) {
            out.push(h("章节与场景"), "");
            if (split.scenes === true) {
                out.push(mdTable(["章节", "章节名", "文件", "场景", "台词", "备注"],
                    tree.chapters.map((c, i) => [
                        i + 1, c.untitled ? "（没填，用 `New Chapter`）" : c.name, c.files.join("、") || "（空）",
                        c.scenes.length, c.says, planned[i].note || "",
                    ])), "");
                const scenes = tree.chapters.flatMap((c, i) => c.scenes.map((sc) => [
                    i + 1, `${sc.entry ? "★ " : ""}${sc.name}`, `${sc.file}:${sc.line}`, sc.says, sc.reachable === false ? "走不到" : "",
                ]));
                const { rows, note } = capped(scenes, MAX_ROWS * 3, "data/chapters.json 的 outline");
                out.push(mdTable(["章节", "场景（label 名）", "位置", "台词", "说明"], rows), note, "");
            } else {
                out.push(mdTable(["章节", "章节名", "场景名", "场景描述", "文件", "台词", "备注"],
                    tree.chapters.map((c, i) => [
                        i + 1,
                        c.untitled ? "（没填，用 `New Chapter`）" : c.name,
                        `${c.scenes[0].entry ? "★ " : ""}${c.scenes[0].untitled ? "（没填，用 `New Scene`）" : c.scenes[0].name}`,
                        c.scenes[0].description || "（没填，不写）",
                        c.files.join("、") || "（空）",
                        c.says,
                        planned[i].note || "",
                    ])), "");
            }
            out.push("⚠️ **一个文件只属于一个章节，而且文件里不会跨到别的章节**——这是迁移者保证的，扫描查不了。", "");
        } else {
            out.push(h("章节与场景"), "", "迁移者还没有分组。", "");
        }
    }

    const issues = chapterIssues(plan, flow.files);
    if (issues.length) {
        out.push("这份分组里有几处前后不一致，扫描只报出来，怎么处理由你判断：", "");
        for (const i of issues) out.push(`- ${i.message}`);
        out.push("");
    }

    const excluded = new Set(plan?.excluded ?? []);
    const left = flow.files.filter((f) => !assigned.has(f.file) && !excluded.has(f.file));
    if (!split.agent && planned.length && left.length) {
        out.push("没有分进任何章节的文件：", "");
        out.push(mdTable(["文件", "台词", "label"], left.map((f) => [f.file, f.says, f.labels.length])), "");
    }

    if (excluded.size) {
        out.push(h("迁移者排除的文件"), "");
        out.push("迁移者看过这些文件，说它们不是剧本（界面、transform、调试残留之类），没有把它们当成故事。「游戏从这里开始」是引擎自己进入的 label（`start`、`splashscreen` 之类）或界面上 `Start()` 指定的 label；「被跳进来」是别的文件里可达的 jump/call 指向它。这两列不为空的，先确认再排除。", "");
        out.push(mdTable(["文件", "台词", "label", "结局", "游戏从这里开始", "被跳进来"],
            [...excluded].map((f) => {
                const row = flow.files.find((x) => x.file === f);
                const entered = (row?.enteredFrom ?? []).filter((e) => e.reachable);
                return [
                    f, row?.says ?? 0, row?.labels.length ?? 0, row?.endings ?? 0,
                    row?.entryPoints?.length ? entryText(row.entryPoints) : "—",
                    entered.length ? entered.slice(0, 3).map((e) => `${e.label} ← ${e.from.map((x) => `${x.file}:${x.line}`).join("、")}`).join("；") : "—",
                ];
            })), "");
    }

    out.push(h("每个文件里有什么"), "");
    out.push("「游玩顺序」是从 `start` 走出来的先后，不是文件名的顺序。被 `persistent.*` 条件挡住的路线（二周目之类）排在一周目路线之后，并在「周目」一列标出来。迁移者排除的文件不在这张表里。", "");
    const { rows, note } = capped(flow.files.filter((f) => !excluded.has(f.file)).map((f) => [
        f.file, f.playOrder === null ? "走不到" : f.playOrder + 1, f.newGamePlus ? "要 persistent 条件" : "", f.says, f.labels.length, f.menus,
        f.labels.slice(0, 4).map((l) => l.name).join("、") + (f.labels.length > 4 ? "…" : ""),
    ]), MAX_ROWS, "data/inventory.json");
    out.push(mdTable(["文件", "游玩顺序", "周目", "台词", "label", "菜单", "label 名"], rows), note, "");

    out.push(h("流程事实"), "");
    const deadMenus = s.unreachableMenus ? `，另有 ${s.unreachableMenus} 个走不到（${s.unreachableChoices} 个选项）` : "";
    out.push(`${s.labels} 个 label，可达 ${s.reachable} 个，走不到 ${s.unreachable} 个；走得到的菜单 ${s.menus} 个（${s.choices} 个选项）${deadMenus}，结局 ${s.endings} 个。`, "");
    for (const w of flow.warnings) out.push(`- ${w.message}`);
    out.push("");

    out.push("#### 剧本逻辑", "");
    out.push("Ren2Leaf 给迁移者画的逻辑图，这里写成表：从入口走得到的每个剧情 label 一行，按游玩顺序排；局部 label 并进所属的 label。「去向」是它走出去的路：`jump`、`call`（跑完回到调用处）、顺序进入下一个 label，菜单的每个选项去哪，以及在这里结束的路线。", "");
    const graph = [...labelGraph(flow).values()].sort((a, b) => (a.playOrder ?? Infinity) - (b.playOrder ?? Infinity));
    const ways = (n) => [
        ...n.edges.map((e) => `${KIND_TEXT[e.kind]} → ${e.to}`),
        ...n.menus.flatMap((m) => m.choices.map((c) =>
            `选项「${c.text}」${c.condition ? `（条件 ${c.condition}）` : ""}${c.to ? ` → ${c.to}` : " 继续往下"}`)),
        n.ending,
        n.dynamic ? `${n.dynamic} 处动态跳转` : null,
    ].filter(Boolean).join("；") || "—";
    const { rows: logic, note: logicNote } = capped(graph.map((n) => [n.name, `${n.file}:${n.line}`, n.says, ways(n)]),
        MAX_ROWS * 2, "data/inventory.json 的 flow.labels");
    out.push(mdTable(["label", "位置", "台词", "去向"], logic), logicNote, "");

    if (flow.menus.length) {
        out.push("#### 菜单与选项", "");
        out.push("「选项里写了什么」是选中之后、走出这个选项之前的赋值：路线常常就是这样分开的，所以没有跳转的选项不等于什么都没做。标了「走不到」的菜单所在的 label 从入口走不到，或者菜单根本不在任何 label 里（写在文件顶层的测试之类），游戏里不会出现。", "");
        const rows2 = [];
        for (const m of flow.menus.slice(0, MAX_ROWS)) {
            for (const c of m.choices) {
                rows2.push([
                    `${m.file}:${m.line}`, menuOwner(m), c.text, c.condition || "—",
                    (c.sets ?? []).map((x) => x.snippet).join("；") || "—",
                    c.target || "顺序往下",
                ]);
            }
        }
        out.push(mdTable(["菜单", "所属 label", "选项", "条件", "选项里写了什么", "去向"], rows2), "");
    }

    if (flow.endings.length) {
        out.push("#### 结局", "", "路线在这里走完：要么以 `return` 收尾（而且不是被 `call` 进来的子流程），要么跳回标题画面。", "");
        out.push(mdTable(["label", "位置", "台词", "周目", "判断"],
            flow.endings.map((e) => [
                e.name, `${e.file}:${e.line}`, e.says, e.newGamePlus ? "要 persistent 条件" : "",
                e.kind === "startEnd" ? "start 自己走到尾（主线以 call 串起来时，这里就是主线的终点）"
                    : e.kind === "namedEnding" ? "名字像结局"
                        : e.kind === "toTitle" ? `跳回标题画面（jump ${e.titleTarget}）`
                            : e.kind === "restart" ? "回标题画面（MainMenu() / renpy.full_restart()）"
                                : "以 return 收尾",
            ])), "");
    }

    if (flow.notEndings?.length) {
        out.push("#### 以 return 收尾但不是结局的", "", "这些也以 `return` 收尾，但 `return` 不是终点。", "");
        out.push(mdTable(["label", "位置", "台词", "为什么不是结局"],
            flow.notEndings.slice(0, MAX_ROWS).map((e) => [e.name, `${e.file}:${e.line}`, e.says, e.reason])), "");
    }

    if (flow.subroutines?.length) {
        out.push("#### 被 call 进来的 label", "", "`call` 和 `jump` 不一样：这些 label 跑完会回到调用它的那一行，后面的语句接着跑。", "");
        out.push(mdTable(["label", "位置", "台词", "被 call 次数", "调用处"],
            flow.subroutines.slice(0, MAX_ROWS).map((e) => [e.name, `${e.file}:${e.line}`, e.says, e.calledFrom, e.callers.join("，")])), "");
    }

    if (flow.unreachable.length) {
        out.push("#### 走不到的 label", "");
        const { rows: r3, note: n3 } = capped(flow.unreachable.map((l) => [l.name, `${l.file}:${l.line}`, l.says, l.reason]), MAX_ROWS, "data/inventory.json");
        out.push(mdTable(["label", "位置", "台词", "原因"], r3), n3, "");
    }

    if (flow.dynamicTargets.length) {
        out.push("#### 运行时才知道目标的跳转", "", "这些边不在图上，上面的可达性可能少算。", "");
        out.push(mdTable(["位置", "所属", "写法", "表达式"],
            flow.dynamicTargets.slice(0, MAX_ROWS).map((e) => [`${e.file}:${e.line}`, e.label || e.screen || "—", e.kind, e.expr || "—"])), "");
    }
    return `${out.join("\n")}\n`;
}

function coverage(shots, screens) {
    const shot = new Set(shots.flatMap((s) => s.meta.find((m) => m[0] === "界面")?.[1]?.split("、") ?? []).map((n) => n.trim()).filter(Boolean));
    return (screens ?? [])
        .filter((s) => s.defined && s.classification !== "layout")
        .map((s) => ({
            name: s.name, category: s.category === "standard" ? "标准" : "自定义",
            shot: shot.has(s.name),
            actions: Object.entries(s.actions ?? {}).map(([k, v]) => `${k}×${v}`).join("、"),
        }))
        .sort((a, b) => Number(a.shot) - Number(b.shot) || a.name.localeCompare(b.name));
}

function screenshotSection(shots, screens, skip) {
    if (skip) return omitted("## 6　界面截图", "界面长什么样、元素在哪里，");
    if (!shots.length) return "## 6　界面截图\n\n没有截图。界面的位置和尺寸只能从代码推，误差很大；回 Ren2Leaf 跑一次截图步骤才会有。\n";
    const out = ["## 6　界面截图", ""];
    out.push("迁移者一边玩一边截的**游戏实际画面**，元素坐标来自引擎，不是从代码推的。坐标是 `x, y, 宽, 高`，按截图分辨率。字号、颜色、描边、对齐不在截图数据里，要自己读 `screens.rpy` 和 gui 变量。", "");
    const multi = (screens ?? []).filter((x) => x.defined && x.persistentReads?.length);
    if (multi.length) {
        out.push(`⚠️ 有 ${multi.length} 个界面会**随 persistent 变**，也就是同一个界面有好几套样子（通关前 / 通关后、锁定 / 解锁）。截图只能拍到当时那一套，另一套要自己从 \`screens.rpy\` 读，或者让迁移者各截一张：`, "");
        out.push(mdTable(["界面", "它读的 persistent", "位置"],
            multi.map((x) => [x.name, x.persistentReads.map((v) => `\`${v}\``).join("、"), x.definitions?.[0] ? `${x.definitions[0].file}:${x.definitions[0].line}` : "—"])), "");
    }
    const screenOf = (s) => s.meta.find((m) => m[0] === "界面")?.[1] || "—";
    out.push(mdTable(["截图", "对应界面", "图", "元素", "说明"],
        shots.map((s) => [s.title, screenOf(s), `[${s.image}](${s.image})`, s.elements.length, s.note || ""])), "");
    const perScreen = new Map();
    for (const s of shots) perScreen.set(screenOf(s), (perScreen.get(screenOf(s)) || 0) + 1);
    const twice = [...perScreen.entries()].filter(([name, n]) => n > 1 && name !== "—");
    if (twice.length) out.push(`同一个界面截了不止一张：${twice.map(([name, n]) => `${name}×${n}`).join("、")}。`, "");

    const rows = coverage(shots, screens);
    if (rows.length) {
        out.push("源码里定义的界面，哪些有截图：", "");
        out.push(mdTable(["界面", "来自", "有截图", "界面里的 action"],
            rows.slice(0, MAX_ROWS).map((r) => [r.name, r.category, r.shot ? "有" : "没有", r.actions || "—"])), "");
    }

    const h = numbering(6);
    for (const s of shots) {
        out.push("", h(s.title), "");
        if (s.note) out.push(s.note, "");
        out.push(`![${s.title}](${s.image})`, "");
        if (s.meta.length) out.push(mdTable(["项", "值"], s.meta), "");
        const rows = s.elements
            .filter((e) => e.boxed || e.type === "Text" || e.type === "Button")
            .slice(0, MAX_ELEMENTS)
            .map((e) => [
                e.type + (e.class ? `（${e.class}）` : ""),
                (e.rect || []).join(", "),
                e.label || e.text || "—",
                typeof e.image === "string" ? e.image : "—",
                // `imagebutton auto "x_%s.png"` is four files; the screenshot only shows one.
                e.states
                    ? Object.entries(e.states).filter(([k]) => k !== "idle").map(([k, v]) => `${k}：${v}`).join("；") || "—"
                    : "—",
                e.location ? `${e.location[0]}:${e.location[1]}` : "—",
            ]);
        if (rows.length) out.push(mdTable(["元素", "位置 x, y, w, h", "文字", "图片", "其它状态的图", "定义处"], rows), "");
        for (const c of s.crops) out.push(`- 切图 ${c.label || c.type || c.n}：[${c.image}](${c.image})（${(c.rect || []).join(", ")}）`);
        if (s.crops.length) out.push("");
    }
    return `${out.join("\n")}\n`;
}

/** Section 7: what the dialogue and the staging are made of, counted. */
function factsSection(facts, hooks, skip) {
    if (skip) return omitted("## 7　文本与演出", "台词里的标签、转场、transform、成就和 persistent，");
    if (!facts) return "## 7　文本与演出\n\n这份扫描结果里没有这部分数据，回 Ren2Leaf 重新诊断一次就有了。\n";
    const f = facts.summary;
    const h = numbering(7);
    const out = ["## 7　文本与演出", ""];
    out.push(`带文字标签的台词 ${f.textTagLines} 句（${f.textTagKinds} 种标签），带 \`[变量]\` 插值的 ${f.interpolatedLines} 句，\`extend\` 续接 ${f.extendLines} 句，说话时顺便换立绘的 ${f.attributedSays} 句；转场 ${f.transitions} 处，\`at\` 上的 transform ${f.atClauses} 处，\`window\` 语句 ${f.windowStatements} 条，\`pause\` ${f.pauses} 处，成就 ${f.achievements} 个、解锁点 ${f.achievementUnlocks} 处。`, "");

    if (facts.textTags.length) {
        out.push(h("台词里的文字标签"), "");
        out.push("Ren'Py 的 `{…}` 标签写在台词文本里。", "");
        out.push(mdTable(["标签", "处数", "示例位置"],
            facts.textTags.map((t) => [`{${t.name}}`, t.count, t.sites.slice(0, 3).join("，")])), "");
    }

    if (facts.interpolations.length) {
        out.push(h("台词里的变量插值"), "");
        out.push(mdTable(["写法", "处数", "示例位置"],
            facts.interpolations.map((t) => [`[${t.name}]`, t.count, t.sites.slice(0, 3).join("，")])), "");
    }

    if (facts.attributedSays.lines) {
        out.push(h("说话行自带立绘属性"), "");
        out.push("原作里 `eileen happy sit \"…\"` 这种行，说这句话的同时把立绘换了。", "");
        const rewritten = [...new Set((hooks ?? []).flatMap((k) => (k.everyTag ? ["所有 tag"] : k.tags)))];
        if (rewritten.length) {
            out.push(`⚠️ 其中 ${rewritten.join("、")} 这几个 tag 的属性会被第 4 节的全局钩子重写：这里写的属性不是最终上屏的属性。`, "");
        }
        out.push(mdTable(["变量", "处数", "示例位置"],
            facts.attributedSays.speakers.map((x) => [x.name, x.count, x.sites.slice(0, 3).join("，")])), "");
        if (facts.attributedSays.attributes.length) {
            out.push(`用到的属性：${facts.attributedSays.attributes.map((a) => `\`${a.name}\`×${a.count}`).join("、")}`, "");
        }
    }

    if (facts.transitions.length) {
        out.push(h("转场"), "");
        out.push(mdTable(["转场", "处数", "示例位置"],
            facts.transitions.map((t) => [t.name, t.count, t.sites.slice(0, 3).join("，")])), "");
    }

    if (facts.transforms.used.length) {
        out.push(h("立绘上的 transform"), "");
        out.push(mdTable(["transform", "用了几处", "示例位置"],
            facts.transforms.used.map((t) => [t.name, t.count, t.sites.slice(0, 3).join("，")])), "");
        if (facts.transforms.longLoopCount) {
            out.push(`其中 ${facts.transforms.longLoopCount} 处带 9999 这种参数，这个位置上通常是循环次数，等于一直动下去（原作靠换画面或 \`hide\` 把它冲掉）；transform 的定义本工具没有读，参数的含义要自己看一眼：`, "");
            out.push(mdTable(["位置", "transform", "对象", "参数"],
                facts.transforms.longLoops.map((t) => [`${t.file}:${t.line}`, t.transform, t.tag || "—", t.arguments || "—"])), "");
        }
    }

    if (facts.window.length || facts.nvl.length) {
        out.push(h("对话框与 NVL"), "");
        out.push(mdTable(["语句", "处数"],
            [...facts.window.map((w) => [`window ${w.name}`, w.count]), ...facts.nvl.map((n) => [`nvl ${n.name}`, n.count])]), "");
    }

    const ach = facts.achievements ?? {};
    if (ach.declared?.length || ach.granted?.length) {
        out.push(h("成就"), "");
        if (ach.wrappers?.length) {
            out.push(`原作把 \`achievement.grant\` 包在 ${ach.wrappers.map((w) => `\`${w}()\``).join("、")} 里，下面的解锁点算的是这个函数的调用处。`, "");
        }
        if (ach.declared.length) {
            out.push(`\`achievement.register\` 声明了 ${ach.declared.length} 个：${ach.declared.map((a) => (a.steam ? `${a.name || "?"}（Steam: \`${a.steam}\`）` : a.name || "?")).join("、")}`, "");
        }
        if (ach.unlockPoints?.length) {
            out.push("**解锁点在调用处，不在 `achievement.grant` 那一行。** 原作把成就写成一个带参数的 label，参数决定解锁哪一个：", "");
            out.push(mdTable(["成就 ID", "Steam ID", "解锁位置", "怎么调用的", "走的分支", "grant 在", "判定"],
                ach.unlockPoints.slice(0, MAX_ROWS).map((u) => [
                    u.name, u.steam || "—", u.site, u.arguments || "—", u.branch || "—", u.grantedAt,
                    u.certain ? "参数对上了" : "参数静态对不上，要自己核",
                ])), "");
        }
        if (ach.granted.length) {
            out.push(ach.unlockPoints?.length ? "按 `achievement.grant` 本身的位置算是这样：" : "", "");
            out.push(mdTable(["成就", "解锁处数", "怎么解锁的", "位置"],
                ach.granted.slice(0, MAX_ROWS).map((a) => [a.name, a.grants, (a.via ?? []).join("、"), a.sites.slice(0, 3).join("，")])), "");
        }
    }

    if (facts.audio.length) {
        out.push(h("音频语句"), "");
        out.push(`用到 ${f.audioFiles} 个音频文件。`, "");
        out.push(mdTable(["语句", "处数"], facts.audio.map((a) => [a.name, a.count])), "");
    }

    const offLine = facts.voices?.offLine ?? [];
    if (offLine.length) {
        const PLAYS_AT = {
            pause: (p) => `第 ${p.line} 行的 \`pause${p.seconds === null ? "" : ` ${p.seconds}`}\` 里播`,
            menu: (p) => `第 ${p.line} 行的菜单出现时播`,
            replaced: (p) => `第 ${p.line} 行又写了一条 \`voice\`，这条没播就被换掉`,
            none: () => "后面没有台词、停顿或菜单，到 label 结尾也没播",
        };
        out.push(h("不在台词上的配音"), "");
        out.push(`原作写了 ${facts.voices.total} 条 \`voice\`，其中 ${offLine.length} 条不跟在台词后面。\`voice\` 在下一次交互时播放，停顿和菜单也算交互，所以有的配音是在停顿或菜单上播的，没有哪句台词带着它。按台词链接配音会漏掉这些，要单独放到表里写的位置；没播的那几条也请告诉迁移者。全部 \`voice\` 及其播放位置见 data/inventory.json 的 \`facts.voices.all\`。`, "");
        out.push(mdTable(["voice 位置", "label", "配音文件", "在哪里播"],
            offLine.slice(0, MAX_ROWS).map((v) => [`${v.file}:${v.line}`, v.label || "—", v.audio, PLAYS_AT[v.playsAt.kind]?.(v.playsAt) ?? v.playsAt.kind])), "");
    }
    return `${out.join("\n")}\n`;
}

/** Whether a missing image definition can ever be on screen, in the last column of 8.2. */
function shownText(r) {
    if (r.kind === "audio") return "—";
    switch (r.shown) {
        case "exact": return `会，${r.shownAt} 原样写出了这一条`;
        case "possible": return `可能，${r.shownAt} 的属性都在这条里，落不落到这条看当时舞台`;
        case "layered": return "layeredimage 的分层文件，按属性组合，没有逐条判断";
        case "none": return "不会，tag 出现过，但没有哪一行的属性能落到这条";
        case "tagNever": return "不会，tag 没出现过";
        default: return yesNo(r.tagShown);
    }
}

/** The label a menu sits in, and whether play ever gets there. */
function menuOwner(m) {
    const owner = m.label || "不在任何 label 里";
    return m.reachable === false ? `${owner}（走不到）` : owner;
}

/** How big a pile of files is, in the unit a person reads. */
function mb(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
    if (n >= 1024 * 1024) return `${Math.round(n / 1024 / 1024)} MB`;
    return `${Math.max(1, Math.round(n / 1024))} KB`;
}

/** What the script points at, and what is in game/. Facts only: no file is edited or converted. */
function assetsSection(assets, skip) {
    if (skip) return omitted("## 8　资产", "引用到的文件在不在、格式对不对、有没有重复，");
    if (!assets) return "## 8　资产\n\n这份扫描结果里没有这部分数据，回 Ren2Leaf 重新诊断一次就有了。\n";
    const a = assets.summary;
    const h = numbering(8);
    const out = ["## 8　资产", ""];
    out.push("Ren'Py 找文件的办法是：先按脚本里写的路径找，找不到再在 `images/`（图像）或 `audio/`（音频）下找一次，并且不分大小写。下面的比对照这个规则来。", "");
    out.push(`${a.imageDefinitions} 条 \`image\` 定义，引用了 ${a.referencedPaths} 个文件路径（图像 ${a.imageReferences} 处、音频 ${a.audioReferences} 处）`
        + (a.resolvedViaPrefix ? `，其中 ${a.resolvedViaPrefix} 处是靠 \`images/\`、\`audio/\` 前缀才找到的` : "")
        + `。\`show\`/\`scene\` 用到 ${a.shownTags} 个 tag。game/ 下媒体文件 ${a.mediaFiles} 个，共 ${mb(a.mediaBytes)}。`, "");
    if (assets.notes?.archives) {
        out.push(`另有 ${assets.notes.archives} 个 \`.rpa\` 归档，本工具不解包；下面说「没有」的文件有可能在归档里。`, "");
    }

    if (assets.constants?.length) {
        out.push(h("给文件起的名字"), "");
        out.push(`\`define xxx = "audio/bgm/a.ogg"\` 这种常量 ${assets.constantsTotal} 个：它们是素材的名字，不是故事变量，所以不在第 4 节的变量表里。剧本里 \`play music bgm_title\` 走的就是这些。`, "");
        const { rows, note } = capped(assets.constants.map((c) => [c.name, c.path, `${c.file}:${c.line}`]), MAX_ROWS, "data/inventory.json");
        out.push(mdTable(["名字", "文件", "位置"], rows), note, "");
    }

    if (assets.geometry?.length) {
        out.push(h("图像定义里带的摆放和变换"), "");
        out.push("画面对不对就看这张表：`xzoom` 为负是左右镜像，`zoom` 不是 1 的要按比例缩放，`align`/`offset` 决定它落在哪里。这些写在 `image` 定义里，剧本里的 `show` 看不出来。", "");
        const { rows, note } = capped(assets.geometry.map((d) => [
            d.name,
            d.statement === "layeredimage" ? "layeredimage" : d.constructor || "image",
            d.proxyOf ? `代理 ${d.proxyOf}` : d.source || (d.paths.length ? d.paths.join("、") : "—"),
            d.properties.map((x) => `${x.name} ${x.value}`).join("；") || "—",
            d.mirrored ? "是" : "",
            d.groups.length
                ? d.groups.map((g) => `${g.name}${g.auto ? "（auto）" : ""}${g.attributeCount ? `：${g.attributes.join("、")}${g.attributeCount > g.attributes.length ? "…" : ""}` : ""}`).join("；")
                : d.attributes.length ? d.attributes.join("、") : "—",
            `${d.file}:${d.line}`,
        ]), MAX_ROWS, "data/inventory.json");
        out.push(mdTable(["image 名", "写法", "图片", "变换", "镜像", "分组 / 属性", "位置"], rows), note, "");
        if (assets.geometryTruncated) out.push(`定义太多，这里只列了前 ${assets.geometry.length} 条，全部在 \`data/inventory.json\` 里。`, "");
        if (assets.autoGroups?.length) {
            out.push(`⚠️ 有 ${assets.autoGroups.length} 个 \`group … auto\` 分组：auto 会把同前缀的图**全部**收进来，定义里没写出来的表情也在里面（${assets.autoGroups.slice(0, 4).map((g) => `${g.image}.${g.group}`).join("、")}${assets.autoGroups.length > 4 ? "…" : ""}）。按定义里列出的属性建角色会漏，要去 \`game/images/\` 下按前缀数一遍。`, "");
        }
    }

    const beforeFindings = out.length;
    if (assets.missing.length) {
        out.push(h("引用了但 game/ 里没有的文件"), "");
        if (a.missingSuperseded) {
            out.push(`共 ${a.missingPaths} 个，其中 ${a.missingSuperseded} 个出自后来又被同名定义覆盖掉的那一条（游戏跑的是后一条，所以这几个文件缺着也不影响）。`, "");
        } else {
            out.push(`共 ${a.missingPaths} 个。`, "");
        }
        const { rows, note } = capped(assets.missing.map((r) => [
            r.path, r.kind === "audio" ? "音频语句" : "image 定义", r.statements.join("、"), r.sites.slice(0, 3).join("，"),
            r.superseded ? "被同名定义覆盖" : shownText(r),
        ]), MAX_ROWS, "data/inventory.json");
        out.push(mdTable(["路径", "引用来源", "引用它的语句", "位置", "剧情里会不会显示这一条"], rows), note, "");
        out.push("最后一列按这一条定义判断，不按 tag。Ren'Py 把一行要的属性和舞台上这个 tag 已有的属性合起来，找包含全部这些属性的定义，所以一行的属性都在这条定义的名字里，它就可能落到这一条。不带属性的 `show x at …` 只给已经在场上的图换位置，沿用原来的属性，不算。真正落到哪一条要看当时舞台上带着什么属性，本工具没有逐行推演。算进来的有 `show`/`scene`，和带属性的台词（`e happy \"…\"`，说话人的 `image=` 是这个 tag）。", "");
    }

    if (assets.caseMismatch.length) {
        out.push(h("大小写和磁盘上不一致的引用"), "");
        out.push("Ren'Py 查文件不分大小写，所以原作跑得起来。", "");
        out.push(mdTable(["脚本里写的", "磁盘上的", "引用处数", "位置"],
            assets.caseMismatch.map((r) => [r.path, r.onDisk || "—", r.references, r.sites.slice(0, 3).join("，")])), "");
    }

    if (assets.unknownTags.length) {
        out.push(h("show / scene 用了但没有定义的 tag"), "");
        out.push("既没有 `image` 定义，`game/images/` 下也没有同名文件。", "");
        out.push(mdTable(["tag", "用了几处", "语句", "位置"],
            assets.unknownTags.map((t) => [t.tag, t.uses, t.statements.join("、"), t.sites.slice(0, 3).join("，")])), "");
    }

    if (assets.unknownCharacterImages.length) {
        out.push(h("角色 image= 指向的 tag 没有对应图像"), "");
        out.push("原作写了 `Character(…, image=\"x\")`，但没有叫 `x` 的 image 定义，`game/images/` 下也没有同名文件。这个 tag 只在「只写属性的台词」（`x happy \"…\"`）里才会被用到。", "");
        out.push(mdTable(["tag", "位置"],
            assets.unknownCharacterImages.map((t) => [t.tag, t.sites.slice(0, 3).join("，")])), "");
    }

    if (assets.formatMismatch.length) {
        out.push(h("扩展名和真实格式不符"), "");
        out.push("按文件头几个字节判断的。", "");
        out.push(mdTable(["文件", "扩展名", "文件头说它是", "大小"],
            assets.formatMismatch.map((f) => [f.path, f.extension, f.actualName || f.actual, mb(f.bytes)])), "");
    }

    if (assets.duplicates.length) {
        out.push(h("内容完全相同的文件"), "");
        out.push(`${a.duplicateGroups} 组、${a.duplicateFiles} 个文件，重复的那几份占 ${mb(a.wastedBytes)}。先按字节数分桶，只有字节数相同的才算 sha256。`, "");
        const big = assets.duplicates.filter((d) => d.bytes >= SMALL_ASSET);
        const small = assets.duplicates.length - big.length;
        const { rows, note } = capped(big.map((d) => [mb(d.bytes), d.files.join("、")]), MAX_ROWS, "data/inventory.json");
        out.push(mdTable(["大小", "内容相同的文件"], rows), note, "");
        if (small) out.push(`另有 ${small} 组每份都不到 ${Math.round(SMALL_ASSET / 1024)} KB，列在 \`data/inventory.json\` 里（Ren'Py 模板自带的 gui 图本来就有好几组是一样的）。`, "");
    }

    const off = assets.offline ?? {};
    if (off.maskedMovies?.length || off.matrixColor?.length || off.formats?.length) {
        out.push(h("要离线处理的素材"), "");
        if (off.maskedMovies?.length) {
            out.push(`带遮罩的 \`Movie\` ${a.maskedMovies} 处：画面和透明通道是两个视频文件。`, "");
            const { rows, note } = capped(off.maskedMovies.map((m) => [m.name, m.play || "—", m.mask || "—", `${m.file}:${m.line}`]), MAX_ROWS, "data/inventory.json");
            out.push(mdTable(["image 名", "画面", "遮罩", "位置"], rows), note, "");
        }
        if (off.matrixColor?.length) {
            out.push(`\`im.*\` 调色图 ${a.matrixColor} 条：同一张图在运行时被改了颜色。`, "");
            const { rows, note } = capped(off.matrixColor.map((x) => [x.name, x.constructor, x.source || "—", `${x.file}:${x.line}`]), MAX_ROWS, "data/inventory.json");
            out.push(mdTable(["image 名", "构造器", "原图", "位置"], rows), note, "");
        }
        if (off.formats?.length) {
            out.push("浏览器放不了的格式：", "");
            out.push(mdTable(["扩展名", "类别", "文件数", "脚本里引用处数", "示例文件"],
                off.formats.map((f) => [f.extension, f.kind, f.count, f.referenced, f.files.slice(0, 3).join("、")])), "");
        }
    }

    if (assets.fonts?.length) {
        out.push(h("字体文件"), "");
        out.push(`${a.fontFiles} 个，共 ${mb(a.fontBytes)}。`
            + (a.fontBytes >= 4 * 1024 * 1024
                ? "**这是要子集化的量**：中文字体整套几 MB 到十几 MB，网页端只需要游戏里真正出现的字，整套打进去会让首次加载很慢。"
                : ""), "");
        out.push(mdTable(["文件", "大小"], assets.fonts.slice(0, MAX_ROWS).map((f) => [f.path, mb(f.bytes)])), "");
        out.push("哪个界面、哪段台词用哪个字体，要自己读 `gui.rpy` 和 `screens.rpy` 里的 `font`、`gui.*_font`。", "");
    }

    if (assets.redefined.length) {
        out.push(h("同一个 image 名定义了多次"), "");
        out.push("Ren'Py 取最后一条。", "");
        out.push(mdTable(["image 名", "定义了几次", "位置", "指向的文件"],
            assets.redefined.map((r) => [r.name, r.count, r.sites.join("，"), r.paths.join("、")])), "");
    }

    if (out.length === beforeFindings) out.push("没有发现引用不到的文件、格式不符或重复的素材。", "");
    return `${out.join("\n")}\n`;
}

/** What the scan could not settle, and what it never looked at. */
function reviewSection(inventory) {
    const review = inventory?.needsReview ?? [];
    const h = numbering(9);
    const out = ["## 9　扫描确定不了的", ""];
    out.push(h("名字或目标是运行时拼出来的"), "");
    if (!review.length) out.push("没有这类条目。", "");
    else {
        out.push("这些地方静态读不出来，要看运行时。", "");
        const { rows, note } = capped(review.map((r) => [`${r.file || "—"}${r.line ? `:${r.line}` : ""}`, r.label || r.screen || "—", r.message]), MAX_ROWS, "data/inventory.json");
        out.push(mdTable(["位置", "所属", "说明"], rows), note, "");
    }
    out.push(h("本工具没有检查的"), "");
    out.push("下面这些 Ren2Leaf 没有查过，这份文件里的任何一节都不代表它们没问题：", "");
    out.push(mdTable(["没查的", "要自己确认什么"], [
        ["素材本身的内容", "第 8 节查了文件在不在、格式对不对、有没有重复；图片的尺寸和透明边、音频的时长和音量、视频的帧率，没有看"],
        ["哪一行落到哪一张立绘", "第 8 节只按 tag 比对；一个 tag 下几十条只差属性的定义，哪一行用哪一条要运行时才知道"],
        ["ATL 动画本身", "transform 的内容只统计了用在哪里，没有读它做了什么；带 `repeat` 的循环只按参数数值猜"],
        ["翻译目录", "`tl/` 里是真译文还是只有引擎字符串"],
        ["字体怎么用", "第 8 节列了有哪些字体文件和多大；哪个界面、哪段台词用哪一个，要自己读 `gui.rpy` 和 `screens.rpy`"],
        ["界面文字样式", "截图给的是坐标和文字，字号、颜色、描边、对齐要自己从 `screens.rpy` 和 gui 变量里读"],
        ["按钮动作", "每个按钮的 `action`（`ShowMenu(…)`、`Start()` 之类）没有逐个列出，截图一节只给了元素"],
        ["回想与播放模式", "画廊的目录在第 4 节（Gallery 对象）；回想（replay）、音乐鉴赏这类另做的模式没有展开"],
        [".rpa / .rpyc", "归档和只有字节码的文件没有解包，里面的脚本和界面不在本文件里"],
    ]), "");
    return `${out.join("\n")}\n`;
}

function filesSection(files) {
    const out = ["## 10　这份包里的文件", ""];
    out.push(mdTable(["文件", "是什么"], files.map((f) => [f.path, f.what])), "");
    out.push("`data/inventory.json` 是完整的扫描结果，本文件里被截断的表都能在它里面找到全量，用 `pack_query` 按类别查。图片的路径就是 `pack_image` 要的路径。", "");
    return `${out.join("\n")}\n`;
}

// ---------------------------------------------------------------- package

/** Everything the package needs, read from the work directory. */
export function collect(game) {
    const workDir = game.workDir;
    const inventory = readJsonFile(path.join(workDir, "inventory.json"));
    const decisions = readDecisions(workDir);
    const chapters = readChapters(workDir);
    const document = readDocument(workDir);
    // Only the characters the migrator kept get their picture in the package.
    const speakers = inventory?.extensions?.speakers?.speakers ?? [];
    const wanted = speakers.filter((sp) => ["main", "pov", "npc", "agent"].includes(decisions.speakers?.[sp.variable]?.role));
    let portraits = new Map();
    try {
        portraits = wanted.length ? resolvePortraits(game, wanted) : new Map();
    } catch {
        portraits = new Map();
    }

    const shots = [];
    for (const name of (fs.existsSync(path.join(workDir, "manual")) ? fs.readdirSync(path.join(workDir, "manual")) : [])) {
        const dir = path.join(workDir, "manual", name);
        const meta = readJsonFile(path.join(dir, "meta.json"));
        const full = path.join(dir, "full.png");
        if (!meta || !fs.existsSync(full)) continue;
        const data = readJsonFile(path.join(dir, "elements.json"), {});
        shots.push({
            key: name,
            title: meta.purpose || (meta.screens ?? []).join("、") || name,
            note: meta.purpose ? `迁移者标注：${meta.purpose}` : "",
            file: full,
            image: `screens/${name}.png`,
            elements: data.elements ?? [],
            gameSize: meta.gameSize ?? null,
            meta: [
                ["界面", (meta.screens ?? []).join("、") || "—"],
                ["分辨率", (meta.gameSize ?? []).join("×") || "—"],
                ["来源", meta.location ? `${meta.location[0]}:${meta.location[1]}` : "—"],
            ],
            crops: (meta.crops ?? []).map((c) => ({ ...c, from: path.join(dir, c.file), image: `screens/${name}-${c.file}` })),
            elementsFile: path.join(dir, "elements.json"),
        });
    }
    return {
        inventory, decisions, chapters, document, portraits,
        shots: shots.slice(0, MAX_SCREENS),
        fingerprint: sourceFingerprint(game.path),
    };
}

/** What is ready and what is missing, for the step header. */
export function readiness(game, parts) {
    const { inventory, decisions, chapters, shots } = parts;
    const skip = parts.document?.skip ?? {};
    const issues = chapterIssues(chapters ?? { chapters: [] }, inventory?.extensions?.flow?.files ?? []);
    const stats = decisionStats(decisions);
    const plan = chapterStats(chapters ?? { chapters: [], split: null, updatedAt: null });
    const roles = Object.values(decisions.speakers ?? {});
    const main = roles.filter((r) => r.role === "main" || r.role === "pov").length;
    const steps = [
        { id: "diagnose", label: "诊断", done: !!inventory, detail: inventory ? "已扫描" : "还没有扫描过", at: inventory?.generatedAt ?? null, required: true },
        { id: "capture", label: "截图", done: shots.length > 0, detail: shots.length ? `${shots.length} 张` : "没有截图，Agent 只能从代码猜界面", required: false },
        {
            id: "speakers", label: "说话人", done: main > 0,
            detail: main
                ? `主要 ${main}，NPC/别名 ${roles.filter((r) => r.role === "npc").length}，临时 ${roles.filter((r) => r.role === "temp").length}，交给 Agent ${roles.filter((r) => r.role === "agent").length}，合并 ${roles.filter((r) => r.mergeInto).length}`
                : "还没分类，所有变量都会被当成独立角色",
            required: false,
        },
        {
            id: "flow", label: "流程与章节", done: plan.chapters > 0 || plan.split?.agent === true,
            detail: plan.split?.agent ? "章节和场景委托 Agent 判断"
                : plan.chapters ? `${plan.chapters} 个章节，${plan.files} 个文件` : "还没分章，Agent 只能自己猜怎么切",
            required: false,
        },
    ];
    for (const step of steps) {
        if (!skip[step.id]) continue;
        step.skipped = true;
        step.done = true;
        step.detail = "不写入文档，交给 Agent 判断";
    }
    return { steps, issues, skip, ready: steps.every((s) => !s.required || s.done) };
}

/** The document the agent reads. Pure: it writes nothing. */
export function buildDocument(game, parts, files) {
    const { inventory, decisions, chapters, portraits, shots, fingerprint } = parts;
    const ext = inventory?.extensions ?? {};
    // What the migrator left to the agent. The scan still ran; only the telling is skipped.
    const skip = parts.document?.skip ?? {};
    return withStepNotes([
        headerSection(game, inventory, fingerprint ?? null, skip),
        speakersSection(ext.speakers, decisions, portraits ?? new Map(), skip.speakers),
        pythonSection(ext.python, skip.diagnose),
        chaptersSection(ext.flow, chapters, skip.flow),
        screenshotSection(shots, inventory?.screens ?? [], skip.capture),
        factsSection(ext.facts, ext.python?.hooks ?? [], skip.diagnose),
        assetsSection(ext.assets, skip.diagnose),
        reviewSection(inventory),
        filesSection(files),
        `---\n\n由 Ren2Leaf 生成于 ${new Date().toISOString()}（补充包格式 v${PACKAGE_VERSION}）\n`,
    ].filter(Boolean).join("\n"), parts.document?.notes);
}

/** The file list of the package, before anything is written. */
export function planFiles(game, parts) {
    const { inventory, decisions, chapters, shots } = parts;
    const files = [{ path: "README.md", what: "给 Agent 看的迁移文档" }];
    const sizeOf = (f) => {
        try {
            return fs.statSync(f).size;
        } catch {
            return 0;
        }
    };
    for (const s of shots) {
        files.push({ path: s.image, what: `截图：${s.title}`, from: s.file, bytes: sizeOf(s.file) });
        for (const c of s.crops) files.push({ path: c.image, what: `切图：${c.label || c.type || c.n}`, from: c.from, bytes: sizeOf(c.from) });
        files.push({ path: `data/screens/${s.key}.elements.json`, what: `${s.title} 的元素坐标`, from: s.elementsFile, bytes: sizeOf(s.elementsFile) });
    }
    for (const [variable, p] of parts.portraits ?? new Map()) {
        files.push({ path: `characters/${variable}${path.extname(p.file)}`, what: `角色 ${variable} 的立绘或对话截图`, from: p.file, bytes: sizeOf(p.file) });
    }
    if (inventory) files.push({ path: "data/inventory.json", what: "完整扫描结果（界面、角色、Python、流程）", content: JSON.stringify(inventory, null, 2) });
    if (Object.keys(decisions.speakers ?? {}).length) {
        files.push({ path: "data/speakers.json", what: "迁移者确认过的说话人身份", content: JSON.stringify(decisions, null, 2) });
    }
    if (chapters?.chapters?.length) {
        // `outline` is the Studio chapters and scenes the split comes to, as the preview drew them.
        const tree = outline(chapters, inventory?.extensions?.flow?.files ?? []);
        files.push({
            path: "data/chapters.json", what: "迁移者定的章节与场景",
            content: JSON.stringify({ ...chapters, outline: tree.ready ? tree.chapters : null }, null, 2),
        });
    }
    for (const f of files) if (f.content !== undefined) f.bytes = Buffer.byteLength(f.content);
    return files;
}

/**
 * Copies one file the earlier steps left in the work directory. A PNG is rewritten with the same
 * pixels in fewer bytes on the way out (see server/png.js): the engine's screenshots carry their
 * scanlines unfiltered, so a package of ten screens is several times larger than it needs to be.
 * Anything that is not a PNG, or that the rewrite leaves no smaller, is copied as it is.
 */
async function copyAsset(from, out) {
    if (path.extname(from).toLowerCase() === ".png") {
        try {
            const small = recompressPng(await fsp.readFile(from), { level: 8 });
            if (small) {
                await fsp.writeFile(out, small);
                return;
            }
        } catch {
            // Fall through to the plain copy: a package is worth more than a saved megabyte.
        }
    }
    await fsp.copyFile(from, out);
}

/** Writes the package into `<dir>/<slug>-ren2leaf`, replacing a package written there before. */
export async function writePackage(game, dir, { overwrite = false } = {}) {
    const parts = collect(game);
    if (!parts.inventory) throw new HttpError(409, "还没有扫描结果，先跑一次诊断", "no_inventory");
    const files = planFiles(game, parts);
    const document = buildDocument(game, parts, files);
    files[0].content = document;

    const target = path.join(dir, `${folderName(game.name, game.id)}-ren2leaf`);
    const marker = path.join(target, "README.md");
    if (fs.existsSync(target)) {
        if (!overwrite) throw new HttpError(409, "目标文件夹已经有一份补充包", "exists");
        // Only ever replace a folder that holds a package we wrote.
        if (!fs.existsSync(marker)) throw new HttpError(409, "同名文件夹里不是 Ren2Leaf 的补充包，换个位置", "not_ours");
        await fsp.rm(target, { recursive: true, force: true });
    }

    let bytes = 0;
    for (const f of files) {
        const out = path.join(target, f.path);
        await fsp.mkdir(path.dirname(out), { recursive: true });
        if (f.content !== undefined) {
            await fsp.writeFile(out, f.content);
        } else {
            await copyAsset(f.from, out);
        }
        f.bytes = (await fsp.stat(out)).size;
        bytes += f.bytes;
    }
    return { dir: target, files: files.map(({ from, content, ...f }) => f), bytes, screenshots: parts.shots.length };
}

export function register(router, { games }) {
    router.get("/api/games/:id/export", ({ params }) => {
        const game = games.get(params.id);
        const parts = collect(game);
        const files = planFiles(game, parts);
        const document = parts.inventory ? buildDocument(game, parts, files) : null;
        if (document) {
            files[0].content = document;
            files[0].bytes = Buffer.byteLength(document);
        }
        const defaultDir = path.join(game.workDir, "export");
        const target = path.join(defaultDir, `${folderName(game.name, game.id)}-ren2leaf`);
        return {
            readiness: readiness(game, parts),
            document,
            bytes: files.reduce((n, f) => n + (f.bytes ?? 0), 0),
            files: files.map(({ from, content, ...f }) => f),
            defaultDir,
            lastExport: fs.existsSync(target) ? { dir: target, at: fs.statSync(target).mtime.toISOString() } : null,
            skillsCommand: SKILLS_COMMAND,
            agentDocs: AGENT_DOCS,
        };
    });

    router.post("/api/games/:id/export/run", async ({ req, params }) => {
        const game = games.get(params.id);
        const body = await readJson(req);
        const dir = body.dir ? String(body.dir) : path.join(game.workDir, "export");
        if (!path.isAbsolute(dir)) throw new HttpError(400, "需要绝对路径", "relative_path");
        await fsp.mkdir(dir, { recursive: true });
        const result = await writePackage(game, dir, { overwrite: body.overwrite !== false });
        games.updateMeta(game.id, { exportedAt: new Date().toISOString(), exportDir: result.dir });
        return result;
    });

    router.post("/api/games/:id/export/pick", async ({ req, params }) => {
        await readJson(req);
        const game = games.get(params.id);
        const picked = await pickFolder("选择补充包的存放位置", path.dirname(game.path));
        if (!picked) return { cancelled: true };
        return { dir: picked };
    });
}
