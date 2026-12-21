// lint-kit 給 agent 看的專案 lint 規則（用法見 engineering-discipline plugin 的 skills/lint-kit/SKILL.md；ESLint 9 flat config：https://eslint.org/docs/latest/use/configure/configuration-files）

const URL_RE = /https?:\/\/\S+/;

const DIRECTIVE_RE =
  /^\s*(eslint(-disable|-enable|-env)?\b|globals?\b|exported\b|@ts-|ts-(check|nocheck|ignore|expect-error)\b|#(end)?region\b|\/\s*<reference\b|istanbul\b|c8\b|v8\b|prettier-ignore\b|webpack[A-Z]|@vite-ignore\b|biome-ignore\b|@jsx\b|@flow\b)/;

const NO_UNLINKED_COMMENT_MSG =
  "註解只留附連結的（issue、規格、引擎 bug、外部文件）。要說的話改放：命名與型別、lint 規則、測試、commit 訊息或專案知識庫。" +
  "如果這句是在替繞路的寫法解釋（延遲、補時序、特例判斷），先修根本原因，不要用註解替它辯護。";

const noUnlinkedComment = {
  meta: {
    type: "suggestion",
    docs: { description: "禁止沒有附連結的說明型註解" },
    schema: [
      {
        type: "object",
        properties: {
          allow: { type: "array", items: { type: "string" } },
          allowJSDoc: { type: "boolean" },
        },
        additionalProperties: false,
      },
    ],
    messages: { unlinked: NO_UNLINKED_COMMENT_MSG },
  },
  create(context) {
    const opt = context.options[0] || {};
    const allow = (opt.allow || []).map((s) => new RegExp(s));
    const sourceCode = context.sourceCode || context.getSourceCode();
    return {
      Program() {
        for (const c of sourceCode.getAllComments()) {
          if (c.type === "Shebang") continue;
          const v = c.value;
          if (URL_RE.test(v)) continue;
          if (DIRECTIVE_RE.test(v)) continue;
          if (c.type === "Block" && v.startsWith("!")) continue;
          if (opt.allowJSDoc && c.type === "Block" && v.startsWith("*")) continue;
          if (allow.some((re) => re.test(v))) continue;
          if (!v.replace(/[\s*/-]/g, "")) continue;
          context.report({ loc: c.loc, messageId: "unlinked" });
        }
      },
    };
  },
};

export const plugin = {
  meta: { name: "agent-rules" },
  rules: { "no-unlinked-comment": noUnlinkedComment },
};

export function noUnlinkedComments(files, o = {}) {
  const { level = "error", ...ruleOpt } = o;
  return {
    files,
    plugins: { "agent-rules": plugin },
    rules: { "agent-rules/no-unlinked-comment": [level, ruleOpt] },
  };
}

export function bannedApis(files, spec) {
  const level = spec.level || "error";
  const rules = {};
  if (spec.globals && spec.globals.length) rules["no-restricted-globals"] = [level, ...spec.globals];
  if (spec.properties && spec.properties.length) rules["no-restricted-properties"] = [level, ...spec.properties];
  if (spec.syntax && spec.syntax.length) rules["no-restricted-syntax"] = [level, ...spec.syntax];
  return { files, rules };
}

export function importBoundaries(list) {
  return list.map((b) => ({
    files: b.from,
    rules: {
      "no-restricted-imports": [b.level || "error", { patterns: [{ group: b.disallow, message: b.message }] }],
    },
  }));
}
