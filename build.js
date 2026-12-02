#!/usr/bin/env node
/**
 * ============================================================================
 *  build.js — 个人主页展厅（my-showcase）核心预构建脚本
 * ----------------------------------------------------------------------------
 *  职责（单文件、零打包工具、纯 Node.js >= 18）：
 *    1. 清理 / 重建 dist/，完整复制 public/ 静态资源
 *    2. 递归读取 content/products|blog 下的 Markdown
 *    3. gray-matter 剥离 Front-matter 元数据（数据契约层）
 *    4. markdown-it + shiki（构建期语法高亮）将正文渲染为原生 HTML
 *    5. 排序：产品按 order 升序；博客 / 日记按 date 倒序
 *    6. 将卡片 HTML 片段装配进 templates/index.html 预留槽位
 *    7. 卡片直接链接到 /articles/<slug>.html 整页（无阅读抽屉）
 *    8. 输出可直接部署的 dist/index.html
 *
 *  用法：node build.js        （或 npm run build）
 * ============================================================================
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const matter = require('gray-matter');
const MarkdownIt = require('markdown-it');
const { createHighlighter } = require('shiki');

/* ---------------------------------------------------------------------------
 * 常量与路径
 * ------------------------------------------------------------------------- */
const ROOT = __dirname;

const DIR = {
  content: path.join(ROOT, 'content'),
  templates: path.join(ROOT, 'templates'),
  public: path.join(ROOT, 'public'),
  dist: path.join(ROOT, 'dist'),
};

/* 草稿目录：content/blog/draft 下的文档与附件永不参与构建（仍正常提交到 Git 仓库），
   把文件移出该目录即自动发布 */
const DRAFT_DIR = path.join(DIR.content, 'blog', 'draft');

const HIGHLIGHT_THEME = 'vitesse-dark'; // 构建期高亮主题（github-dark / vitesse-dark 二选一）

// 预加载常用语言，避免构建期反复动态加载
const PRELOAD_LANGS = [
  'javascript', 'typescript', 'tsx', 'jsx', 'json', 'html', 'css',
  'markdown', 'bash', 'shell', 'rust', 'python', 'sql', 'yaml', 'docker', 'toml',
];

/* ---------------------------------------------------------------------------
 * 小工具
 * ------------------------------------------------------------------------- */

/** 将任意字符串转成安全的 URL slug */
function slugify(str) {
  return String(str)
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^\w\u4e00-\u9fa5-]/g, '')
    .replace(/-+/g, '-')
    .slice(0, 64);
}

/** HTML 转义（用于把元数据安全地注入模板属性 / 文本） */
function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 属性转义：换行、引号一并处理 */
function escAttr(str) {
  return escHtml(str).replace(/\n/g, '&#10;');
}

/**
 * 站内根绝对路径（/xxx）转站点根相对路径（xxx），外链原样保留。
 * GitHub Pages 项目站点部署在子路径（如 /Manus/）下，页面内以 / 开头的
 * 引用会落到域名根导致 404；index.html / workspace.html 位于站点根，
 * 去掉前导斜杠的相对写法在两个位置都能正确解析。
 */
function rootRel(url) {
  const s = String(url ?? '');
  return s.startsWith('/') && !s.startsWith('//') ? s.slice(1) : s;
}

/** 模板 token 替换：{{KEY}} -> value（split/join 避免正则替换陷阱） */
function applyTokens(template, tokens) {
  let out = template;
  for (const [key, value] of Object.entries(tokens)) {
    out = out.split(`{{${key}}}`).join(String(value ?? ''));
  }
  return out;
}

/** 统一时间比较值：'YYYY-MM-DD' / 'YYYY-MM-DD HH:mm' 均可用 */
function toTime(value) {
  if (value == null) return -Infinity;
  const t = Date.parse(String(value).replace(' ', 'T'));
  return Number.isNaN(t) ? -Infinity : t;
}

/** 从 Markdown 链接语法中提取 URL，如 "[https://a.com](https://a.com)" */
function extractUrl(raw) {
  if (raw == null) return '';
  const s = String(raw).trim();
  const m = s.match(/^\[[^\]]*\]\(([^)]+)\)$/);
  return m ? m[1] : s;
}

/** HTML 转纯文本（用于工作台正文搜索索引）：剥标签 + 还原实体 + 压缩空白 */
function htmlToText(html) {
  return String(html ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/** JSON 安全嵌入 <script type="application/json">：仅需防止提前闭合标签 */
function jsonForScriptTag(value) {
  return JSON.stringify(value).replace(/<\//g, '<\\/');
}

/* ---------------------------------------------------------------------------
 * 图标库（内联 SVG，避免引入图标字体；元数据中只存图标名）
 * ------------------------------------------------------------------------- */
const ICONS = {
  github: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22"/></svg>',
  twitter: '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>',
  mail: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>',
  link: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
  globe: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
  demo: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
  close: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>',
};

/* ---------------------------------------------------------------------------
 * Markdown 渲染器
 *   html: true —— 知识库迁移文档含大量原始 HTML（<table>/<audio>/<span> 等），
 *   内容为单作者可信来源，放开以保证正文按原样渲染
 * ------------------------------------------------------------------------- */
function createMarkdownRenderer({ breaks = false } = {}) {
  const md = new MarkdownIt({
    html: true,        // 允许 Markdown 中的原始 HTML（内容层为本人维护的可信文档）
    linkify: true,     // 裸链接自动转 <a>
    breaks,            // 朋友圈：单换行即换行
    typographer: true,
    highlight(code, lang) {
      if (!lang) return ''; // 交给 markdown-it 默认转义
      try {
        return highlighter.codeToHtml(code, { lang, theme: HIGHLIGHT_THEME });
      } catch {
        try {
          return highlighter.codeToHtml(code, { lang: 'text', theme: HIGHLIGHT_THEME });
        } catch {
          return ''; // 最终兜底：默认转义 + 朴素 <pre>
        }
      }
    },
  });

  // 外部链接一律新窗口打开（安全加固）
  const defaultLinkOpen = md.renderer.rules.link_open ||
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const href = token.attrGet('href') || '';
    if (/^https?:\/\//.test(href)) {
      token.attrSet('target', '_blank');
      token.attrSet('rel', 'noopener noreferrer');
    }
    return defaultLinkOpen(tokens, idx, options, env, self);
  };

  // 标题自动生成锚点 id（长文内可深链）
  const defaultHeadingOpen = md.renderer.rules.heading_open ||
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.heading_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const inline = tokens[idx + 1];
    const text = inline ? inline.content.replace(/<[^>]*>/g, '').trim() : '';
    if (text) token.attrSet('id', slugify(text));
    return defaultHeadingOpen(tokens, idx, options, env, self);
  };

  return md;
}

/* shiki 高亮器（构建期创建一次，全局复用） */
let highlighter = null;

/* ---------------------------------------------------------------------------
 * 内容读取与解析
 * ------------------------------------------------------------------------- */

/**
 * 读取目录下所有 .md（递归含子目录），剥离 Front-matter，返回原始记录。
 * slug：优先 front-matter 的 slug；其次文件名；重名组整组回退到目录路径派生，保证全局唯一。
 * excludeDirs：相对 dir 的一级目录名，命中的目录整棵子树跳过（用于草稿区）。
 */
function readMarkdownFiles(dir, { excludeDirs = [] } = {}) {
  if (!fs.existsSync(dir)) {
    console.warn(`目录不存在，跳过：${path.relative(ROOT, dir)}`);
    return [];
  }
  const records = [];
  const walk = (cur) => {
    for (const name of fs.readdirSync(cur).sort()) {
      const full = path.join(cur, name);
      if (fs.statSync(full).isDirectory()) {
        // 排除目录（草稿区）：整棵子树都不读取
        if (cur === dir && excludeDirs.includes(name)) continue;
        walk(full);
        continue;
      }
      if (!name.endsWith('.md')) continue;
      const relPath = path.relative(dir, full).replace(/\\/g, '/');
      const raw = fs.readFileSync(full, 'utf8');
      const { data, content } = matter(raw);
      records.push({ relPath, file: name, data, body: content });
    }
  };
  walk(dir);

  const byStem = new Map();
  for (const r of records) {
    r.stemSlug = slugify(r.file.replace(/\.md$/, ''));
    if (!byStem.has(r.stemSlug)) byStem.set(r.stemSlug, []);
    byStem.get(r.stemSlug).push(r);
  }
  const used = new Set();
  for (const r of records) {
    const group = byStem.get(r.stemSlug);
    let candidate = String(r.data.slug || '').trim();
    if (!candidate) {
      candidate = group.length === 1
        ? r.stemSlug
        : slugify([...r.relPath.split('/').slice(0, -1), r.file.replace(/\.md$/, '')].join('-'));
    }
    if (!candidate) candidate = 'post';
    let final = candidate;
    let n = 2;
    while (used.has(final)) final = `${candidate}-${n++}`;
    used.add(final);
    r.slug = final;
  }
  return records;
}

/**
 * 复制 content/blog 下的非 Markdown 附件（图片 / 音频 / PDF 等）到 dist/blog/<相对路径>，
 * 与源站 /blog/... 的 URL 结构保持一致，正文中的绝对引用（如 /blog/audio/...）才能命中。
 * 草稿目录（content/blog/draft）下的附件同样不复制，避免草稿资源被发布。
 */
function copyBlogAssets() {
  const src = path.join(DIR.content, 'blog');
  if (!fs.existsSync(src)) return;
  const walk = (cur) => {
    for (const name of fs.readdirSync(cur)) {
      const full = path.join(cur, name);
      if (fs.statSync(full).isDirectory()) {
        if (full === DRAFT_DIR) continue; // 草稿附件不发布
        walk(full);
        continue;
      }
      if (name.endsWith('.md')) continue;
      const rel = path.relative(src, full);
      const dest = path.join(DIR.dist, 'blog', rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(full, dest);
    }
  };
  walk(src);
}

/**
 * 把渲染后 HTML 中指向站内附件的相对引用（如 ./media/x.png）改写为 /blog/<文档目录>/... 绝对路径，
 * 使 /articles/<slug>.html 整页里的相对图片 / 音频引用正确命中 dist/blog 下的附件。
 * 仅当目标文件真实存在于 content/blog 下时改写；站内 .md 互链不改写。
 */
function rewriteRelativeAssets(html, relDir) {
  return html.replace(/(src|href)="([^"]+)"/g, (m, attr, url) => {
    if (/^(https?:|\/\/|\/|#|data:|mailto:)/.test(url)) return m;
    if (/\.md($|[?#])/.test(url)) return m;
    const clean = url.split('#')[0].split('?')[0];
    const base = path.join(DIR.content, 'blog', relDir);
    const asset = path.resolve(base, clean);
    if (!asset.startsWith(path.join(DIR.content, 'blog'))) return m;
    if (!fs.existsSync(asset) || !fs.statSync(asset).isFile()) return m;
    const rel = path.relative(path.join(DIR.content, 'blog'), asset).replace(/\\/g, '/');
    return `${attr}="/blog/${encodeURI(rel)}"`;
  });
}

/** 读取并校验 profile.json（个人信息配置） */
function readProfile() {
  const file = path.join(DIR.content, 'profile.json');
  if (!fs.existsSync(file)) {
    throw new Error(`缺少必需文件：${path.relative(ROOT, file)}`);
  }
  let profile;
  try {
    profile = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`profile.json 解析失败：${err.message}`);
  }
  const required = ['name', 'tagline'];
  for (const key of required) {
    if (!profile[key]) throw new Error(`profile.json 缺少必填字段：${key}`);
  }
  profile.socials = Array.isArray(profile.socials) ? profile.socials : [];
  return profile;
}

/* 工作台分类（key = content/blog 一级目录名，与 scripts/normalize-blog.js 写出的 category 一致） */
const CATEGORY_LABEL = {
  blog: '长文',
  job: '求职',
  knowledge: '知识库',
  draft: '随笔', // 草稿目录不参与构建，此映射仅用于 category: draft 的标签显示
  podcast: '播客',
  relax: '闲聊',
  web: '资源分享',
  skills: '技能',
  about: '关于',
};

/* ---------------------------------------------------------------------------
 * 卡片片段渲染（数据 -> 模板 -> HTML 字符串）
 * ------------------------------------------------------------------------- */

function loadTemplate(name) {
  const file = path.join(DIR.templates, name);
  return fs.readFileSync(file, 'utf8');
}

/** 产品卡片 */
const DEMO_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>';

function renderProductCard(tpl, product, index) {
  const status = String(product.data.status || 'Active').toLowerCase();
  const techChips = (product.data.tech_stack || [])
    .map((t) => `<span class="chip">${escHtml(t)}</span>`)
    .join('');
  const demoUrl = extractUrl(product.data.demo_url);
  const repoUrl = extractUrl(product.data.repo_url);

  /* 操作按钮按需渲染：未配置的链接不出按钮 */
  const actions =
    (demoUrl
      ? `<a class="btn btn-text" href="${escAttr(demoUrl)}" target="_blank" rel="noopener noreferrer">${DEMO_ICON}<span>Demo</span></a>`
      : '') +
    (repoUrl
      ? `<a class="btn btn-text" href="${escAttr(repoUrl)}" target="_blank" rel="noopener noreferrer">${ICONS.github}<span>GitHub</span></a>`
      : '') +
    `<a class="btn btn-primary" href="articles/${escAttr(product.slug)}.html"><span>了解详情</span></a>`;

  return applyTokens(tpl, {
    INDEX: index,
    SLUG: product.slug,
    TITLE: escHtml(product.data.title || 'Untitled'),
    TAGLINE: escHtml(product.data.tagline || ''),
    COVER: escAttr(rootRel(product.data.cover || 'assets/products/placeholder.svg')),
    STATUS: escHtml(product.data.status || 'Active'),
    STATUS_CLASS: status.replace(/[^a-z0-9-]/g, ''),
    TECH: techChips,
    ACTIONS: actions,
  });
}

/** 博客卡片 */
function renderBlogCard(tpl, post, index) {
  const tags = (post.data.tags || [])
    .map((t) => `<span class="tag">#${escHtml(t)}</span>`)
    .join('');
  const tagsRaw = (post.data.tags || []).map((t) => String(t).toLowerCase()).join(' ');
  const date = String(post.data.date || '');

  return applyTokens(tpl, {
    INDEX: index,
    SLUG: post.slug,
    URL: `articles/${post.slug}.html`,
    TITLE: escHtml(post.data.title || 'Untitled'),
    SUMMARY: escHtml(post.data.summary || ''),
    DATE: escHtml(date),
    DATE_FULL: escHtml(date.replace(' ', 'T') || ''),
    READ_TIME: escHtml(post.data.read_time || '5 min'),
    TAGS: tags,
    TAGS_RAW: escAttr(tagsRaw),
  });
}

/** 朋友圈动态 */

/* ---------------------------------------------------------------------------
 * 站务页数据：数据统计 / 更新日志
 * ------------------------------------------------------------------------- */

/** 统计草稿目录下的 Markdown 数量（draft 不参与构建，只用于展示「还有多少没发」） */
function countDrafts() {
  let n = 0;
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.md')) n += 1;
    }
  };
  walk(DRAFT_DIR);
  return n;
}

/**
 * 汇总站点统计
 * - 字数：正文去空白字符后的长度（不含 Front-matter）
 * - 月份 / 年份：按 Front-matter 的 date 前 7 / 4 位
 */
function computeStats(posts) {
  const tags = new Map();
  const cats = new Map();
  const months = new Map();
  const years = new Map();
  let chars = 0;
  let featured = 0;
  let noDate = 0;

  for (const p of posts) {
    chars += String(p.body || '').replace(/\s/g, '').length;
    if (p.data.featured === true) featured += 1;

    for (const t of p.data.tags || []) tags.set(t, (tags.get(t) || 0) + 1);

    const label = p.categoryLabel || p.category || '未分类';
    cats.set(label, (cats.get(label) || 0) + 1);

    const date = String(p.data.date || '');
    const ym = /^(\d{4})-(\d{2})/.exec(date);
    if (ym) {
      const key = `${ym[1]}-${ym[2]}`;
      months.set(key, (months.get(key) || 0) + 1);
      years.set(ym[1], (years.get(ym[1]) || 0) + 1);
    } else {
      noDate += 1;
    }
  }

  /* 月份补零：从最早到最晚连续铺满，空缺月份照样画出来（如实反映断更） */
  const monthList = [];
  if (months.size) {
    const keys = [...months.keys()].sort();
    const [fy, fm] = keys[0].split('-').map(Number);
    const [ly, lm] = keys[keys.length - 1].split('-').map(Number);
    let y = fy;
    let m = fm;
    while (y < ly || (y === ly && m <= lm)) {
      const key = `${y}-${String(m).padStart(2, '0')}`;
      monthList.push({ key, value: months.get(key) || 0 });
      m += 1;
      if (m > 12) { m = 1; y += 1; }
    }
  }

  return {
    posts: posts.length,
    chars,
    featured,
    noDate,
    drafts: countDrafts(),
    tags: [...tags.entries()].sort((a, b) => b[1] - a[1]),
    cats: [...cats.entries()].sort((a, b) => b[1] - a[1]),
    months: monthList,
    years: [...years.entries()].sort((a, b) => b[0].localeCompare(a[0])),
  };
}

/** 月份柱状图：构建期直出内联 SVG，无图表库、无运行时脚本 */
function renderMonthChart(months) {
  if (!months.length) return '<p class="empty-state">还没有带日期的文章。</p>';

  const W = 760;
  const H = 250;
  const padL = 34;
  const padR = 10;
  const padT = 18;
  const padB = 30;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const max = Math.max(...months.map((m) => m.value), 1);
  const step = innerW / months.length;
  const barW = Math.min(34, step * 0.5);

  const parts = [];
  parts.push(`<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="按月发布数量">`);

  /* 水平网格 + 刻度 */
  for (let i = 0; i <= 4; i += 1) {
    const ratio = i / 4;
    const y = padT + innerH * (1 - ratio);
    const val = Math.round(max * ratio);
    parts.push(`<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-width="1"/>`);
    parts.push(`<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="10" font-family="var(--font-mono)" fill="var(--text-faint)">${val}</text>`);
  }

  months.forEach((m, i) => {
    const cx = padL + step * i + step / 2;
    const h = innerH * (m.value / max);
    const y = padT + innerH - h;
    if (m.value > 0) {
      parts.push(`<rect x="${(cx - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(h, 3).toFixed(1)}" rx="5" fill="var(--accent)"><title>${m.key} · ${m.value} 篇</title></rect>`);
      parts.push(`<text x="${cx.toFixed(1)}" y="${(y - 6).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="600" font-family="var(--font-mono)" fill="var(--accent)">${m.value}</text>`);
    } else {
      parts.push(`<rect x="${(cx - barW / 2).toFixed(1)}" y="${padT + innerH - 2}" width="${barW.toFixed(1)}" height="2" rx="1" fill="var(--border-strong)"><title>${m.key} · 0 篇</title></rect>`);
    }
    /* 标签：月份跨年时补上年份前缀 */
    const label = months.some((x) => x.key.slice(0, 4) !== m.key.slice(0, 4))
      ? `${m.key.slice(2, 4)}/${m.key.slice(5)}`
      : `${Number(m.key.slice(5))}月`;
    parts.push(`<text x="${cx.toFixed(1)}" y="${H - 9}" text-anchor="middle" font-size="10" font-family="var(--font-mono)" fill="var(--text-faint)">${label}</text>`);
  });

  parts.push('</svg>');
  return parts.join('');
}

/** 条形排行：名称 / 比例条 / 数量 */
function renderRank(entries, limit = 12) {
  const list = entries.slice(0, limit);
  if (!list.length) return '<p class="empty-state">暂无数据。</p>';
  const max = Math.max(...list.map((e) => e[1]), 1);
  return list
    .map(([name, value]) => {
      const pct = Math.max(2, Math.round((value / max) * 100));
      return `<div class="rank-row">
        <span class="rank-name" title="${escAttr(name)}">${escHtml(name)}</span>
        <span class="rank-bar"><span style="width:${pct}%"></span></span>
        <span class="rank-num">${value}</span>
      </div>`;
    })
    .join('');
}

/** 读取 git log；仓库缺失或非 Git 环境时返回 null，页面会降级提示 */
function readGitLog(limit = 160) {
  try {
    const raw = execSync(
      `git log -n ${limit} --date=short --pretty=format:%ad%x09%h%x09%s`,
      { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    if (!raw) return null;

    const TYPE_RE = /^([a-zA-Z]+)(\([^)]*\))?!?:\s*/;
    const groups = new Map();

    for (const line of raw.split('\n')) {
      const [date, hash, ...rest] = line.split('\t');
      const subject = rest.join('\t') || '';
      if (!date || !hash) continue;
      const m = TYPE_RE.exec(subject);
      const type = m ? m[1].toLowerCase() : 'note';
      const text = m ? subject.slice(m[0].length) : subject;
      if (!groups.has(date)) groups.set(date, []);
      groups.get(date).push({ hash, type, text });
    }
    return groups;
  } catch (_) {
    return null;
  }
}

/** 渲染更新日志时间轴 */
function renderGitLog(groups) {
  if (!groups || !groups.size) return null;
  const KNOWN = ['feat', 'fix', 'docs', 'style', 'chore', 'content', 'refactor', 'test', 'perf'];
  const out = [];
  for (const [date, items] of groups) {
    out.push('<div class="log-group">');
    out.push(`<p class="log-date">${escHtml(date)}</p>`);
    out.push('<ul class="log-list">');
    for (const it of items) {
      const type = KNOWN.includes(it.type) ? it.type : 'note';
      const label = type === 'note' ? 'misc' : type;
      out.push(
        `<li class="log-item"><span class="log-type is-${escAttr(type)}">${escHtml(label)}</span>` +
        `<span>${escHtml(it.text)}</span><span class="log-hash">${escHtml(it.hash)}</span></li>`
      );
    }
    out.push('</ul></div>');
  }
  return `<div class="timeline">${out.join('')}</div>`;
}

/* ---------------------------------------------------------------------------
 * 主流程
 * ------------------------------------------------------------------------- */

async function main() {
  const started = performance.now();

  /* -- 0. 日志工具（微小的彩色输出） -- */
  const c = (n, s) => `\x1b[${n}m${s}\x1b[0m`;
  const log = {
    step: (s) => console.log(c(36, '· ') + s),
    ok: (s) => console.log(c(32, '✔ ') + s),
    warn: (s) => console.log(c(33, '⚠ ') + s),
    err: (s) => console.error(c(31, '✖ ') + s),
  };

  try {
    /* -- 1. 清理并重建 dist/ -- */
    log.step('清理并重建 dist/ …');
    fs.rmSync(DIR.dist, { recursive: true, force: true });
    fs.mkdirSync(DIR.dist, { recursive: true });

    /* -- 2. 复制 public/ 静态资源 -- */
    log.step('复制 public/ 静态资源 …');
    fs.cpSync(DIR.public, DIR.dist, { recursive: true });
    log.ok('静态资源已复制');

    /* -- 3. 读取个人信息配置 -- */
    const profile = readProfile();

    /* -- 4. 读取全部 Markdown 内容（草稿目录 content/blog/draft 整棵子树跳过） -- */
    log.step('读取内容（已排除草稿目录 content/blog/draft）…');
    const products = readMarkdownFiles(path.join(DIR.content, 'products'));
    const posts = readMarkdownFiles(path.join(DIR.content, 'blog'), { excludeDirs: ['draft'] });

    /* 分类标注（category 由 front-matter 提供，缺省为根目录「长文」） */
    for (const p of posts) {
      p.category = String(p.data.category || 'blog');
      p.categoryLabel = CATEGORY_LABEL[p.category] || p.category;
    }

    /* -- 4.5 复制知识库附件（图片/音频/PDF 等）到 dist/blog -- */
    log.step('复制 content/blog 附件到 dist/blog …');
    copyBlogAssets();

    /* -- 5. 初始化 shiki 高亮器 -- */
    log.step('初始化 shiki 语法高亮 …');
    highlighter = await createHighlighter({
      themes: [HIGHLIGHT_THEME],
      langs: PRELOAD_LANGS,
    });

    /* -- 6. 渲染正文（产品/博客共用一个实例） -- */
    const mdMain = createMarkdownRenderer({ breaks: false });

    for (const p of products) p.html = mdMain.render(p.body);
    for (const p of posts) {
      p.html = rewriteRelativeAssets(mdMain.render(p.body), path.dirname(p.relPath));
    }

    /* -- 7. 排序 -- */
    products.sort((a, b) => (Number(a.data.order) || 999) - (Number(b.data.order) || 999));
    posts.sort((a, b) => toTime(b.data.date) - toTime(a.data.date));

    /* -- 8. 渲染卡片片段（首页「精选长文」仅收录 featured: true 的文档） -- */
    const tplProduct = loadTemplate('product-card.html');
    const tplBlog = loadTemplate('blog-card.html');

    const featuredPosts = posts.filter((p) => p.data.featured === true);
    const productCards = products.map((p, i) => renderProductCard(tplProduct, p, i)).join('\n');
    const blogCards = featuredPosts.map((p, i) => renderBlogCard(tplBlog, p, i)).join('\n');

    /* -- 9. 动态生成筛选 chips（首页精选长文标签） -- */
    const allTags = [...new Set(featuredPosts.flatMap((p) => p.data.tags || []))];
    const tagChips = ['all', ...allTags]
      .map((t) => `<button class="filter-chip${t === 'all' ? ' is-active' : ''}" data-filter="${escAttr(t)}">${t === 'all' ? '全部' : `#${escHtml(t)}`}</button>`)
      .join('');

    /* -- 10. 装配主模板 -- */
    log.step('装配 templates/index.html …');
    const indexTpl = loadTemplate('index.html');
    const socialsHtml = profile.socials
      .map((s) => {
        const icon = ICONS[s.icon] || ICONS.link;
        /* mailto 链接渲染为复制按钮：点击复制邮箱地址，而非唤起邮件客户端 */
        if (s.url.startsWith('mailto:')) {
          const email = s.url.slice('mailto:'.length);
          return `<button type="button" class="social-pill" data-copy-email="${escAttr(email)}" aria-label="${escAttr(s.label)} ${escAttr(email)}">${icon}<span>${escHtml(s.label)}</span></button>`;
        }
        return `<a class="social-pill" href="${escAttr(rootRel(s.url))}" target="_blank" rel="noopener noreferrer" aria-label="${escAttr(s.label)}">${icon}<span>${escHtml(s.label)}</span></a>`;
      })
      .join('');

    const buildMeta =
      `Built in ${(performance.now() - started).toFixed(0)}ms · ` +
      `${products.length} 作品 · ${posts.length} 篇长文 · ` +
      new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

    /* 主页 Hero 实时统计（数字滚动动效由前端 JS 驱动） */
    const heroStats = [
      `<span class="stat-item"><b class="stat-num" data-count="${products.length}">0</b><span>作品</span></span>`,
      `<span class="stat-item"><b class="stat-num" data-count="${posts.length}">0</b><span>长文</span></span>`,
      `<span class="stat-item"><b class="stat-num" data-count="${posts.length + products.length}">0</b><span>文档</span></span>`,
    ].join('');

    /* Hero 多句循环打字机短语（profile.typewriter 未配置时退化为单句 tagline） */
    const typewriterPhrases = Array.isArray(profile.typewriter) && profile.typewriter.length
      ? profile.typewriter.map(String)
      : [profile.tagline];

    const html = applyTokens(indexTpl, {
      PROFILE_NAME: escHtml(profile.name),
      COPYRIGHT_NAME: escHtml(profile.copyright_name || profile.name),
      PROFILE_HANDLE: escHtml(profile.handle || ''),
      PROFILE_TAGLINE: escHtml(profile.tagline),
      PROFILE_AVATAR: escAttr(rootRel(profile.avatar || 'assets/avatar/avatar.svg')),
      PROFILE_STATUS: escHtml(profile.status?.text || 'Building cool things'),
      PROFILE_STATUS_EMOJI: escHtml(profile.status?.emoji || '🟢'),
      PROFILE_LOCATION: escHtml(profile.location || ''),
      PROFILE_AVAILABLE: escHtml(profile.available_for || ''),
      PROFILE_SOCIALS: socialsHtml,
      HERO_STATS: heroStats,
      TYPEWRITER_PHRASES: escAttr(JSON.stringify(typewriterPhrases)),
      GITHUB_USERNAME: escAttr(profile.github_username || ''),
      PRODUCTS: productCards,
      BLOG: blogCards,
      BLOG_FILTERS: tagChips,
      BUILD_META: escHtml(buildMeta),
    });

    /* -- 12. 写入主页输出 -- */
    fs.writeFileSync(path.join(DIR.dist, 'index.html'), html, 'utf8');

    /* -- 13. 工作台页：三栏阅读器（左文档树 / 中阅读区 / 右目录） -- */
    log.step('装配 templates/workspace.html …');

    const KIND_LABEL = { product: '作品', blog: '长文' };

    const docItems = [
      ...products.map((p) => ({
        kind: 'product',
        slug: p.slug,
        title: String(p.data.title || 'Untitled'),
        desc: String(p.data.tagline || ''),
        date: String(p.data.date || ''),
        side: String(p.data.status || 'Active'),
        href: `/articles/${p.slug}.html`,
        text: htmlToText(p.html),
      })),
      ...posts.map((p) => ({
        kind: 'blog',
        cat: p.category,
        catLabel: p.categoryLabel,
        slug: p.slug,
        title: String(p.data.title || 'Untitled'),
        desc: String(p.data.summary || ''),
        date: String(p.data.date || ''),
        side: String(p.data.read_time || ''),
        href: `/articles/${p.slug}.html`,
        text: htmlToText(p.html),
      })),
    ];
    docItems.sort((a, b) => toTime(b.date) - toTime(a.date));

    /* 目录树：一级为分类目录（含虚拟组「长文」「产品」），其下按真实子目录逐级折叠。
       节点：{ type:'dir', key, label, children } / { type:'doc', slug, title, date, read, kind } */
    const WS_DIR_LABEL = { ...CATEGORY_LABEL, product: '作品' };
    const treeRoot = { type: 'dir', key: '', label: '文档', children: [] };
    const dirNodes = new Map();
    const ensureDir = (key) => {
      if (key === '') return treeRoot;
      if (dirNodes.has(key)) return dirNodes.get(key);
      const node = {
        type: 'dir',
        key,
        label: key.includes('/') ? key.slice(key.lastIndexOf('/') + 1) : (WS_DIR_LABEL[key] || key),
        children: [],
      };
      dirNodes.set(key, node);
      ensureDir(key.includes('/') ? key.slice(0, key.lastIndexOf('/')) : '').children.push(node);
      return node;
    };

    const preferredCats = ['knowledge', 'job', 'podcast', 'relax', 'web', 'skills', 'about'];
    for (const c of [...preferredCats, 'blog', 'product']) ensureDir(c);
    for (const p of posts) {
      if (!preferredCats.includes(p.category) && p.category !== 'blog') ensureDir(p.category);
      const relDir = path.dirname(p.relPath).replace(/\\/g, '/');
      ensureDir(relDir === '.' ? 'blog' : relDir).children.push({
        type: 'doc',
        slug: p.slug,
        title: String(p.data.title || 'Untitled'),
        date: String(p.data.date || ''),
        read: String(p.data.read_time || ''),
        kind: 'blog',
      });
    }
    for (const p of products) {
      ensureDir('product').children.push({
        type: 'doc',
        slug: p.slug,
        title: String(p.data.title || 'Untitled'),
        date: String(p.data.date || ''),
        read: '',
        kind: 'product',
      });
    }

    /* 组内排序：子目录在前（拼音序），文档随后（已按日期倒序插入）；根级按偏好序 */
    const sortTree = (node) => {
      const dirs = node.children.filter((c) => c.type === 'dir')
        .sort((a, b) => a.label.localeCompare(b.label, 'zh'));
      const docs = node.children.filter((c) => c.type === 'doc');
      node.children = [...dirs, ...docs];
      dirs.forEach(sortTree);
    };
    sortTree(treeRoot);
    {
      const rootDirs = treeRoot.children.filter((c) => c.type === 'dir');
      treeRoot.children = [
        ...[...preferredCats, 'blog', 'product'].flatMap((k) => rootDirs.filter((d) => d.key === k)),
        ...rootDirs.filter((d) => ![...preferredCats, 'blog', 'product'].includes(d.key)),
        ...treeRoot.children.filter((c) => c.type === 'doc'),
      ];
    }
    /* Wiki 导览：为每个目录（分类 / 子目录 / 虚拟组）生成一个导览文档，
       列出本目录的子目录与文档；树内置于各文件夹首位，面包屑点击即跳转到导览 */
    const wikiRecords = [];
    {
      const usedWikiSlugs = new Set([...posts.map((p) => p.slug), ...products.map((p) => p.slug)]);
      const wikiSlugOf = (key) => {
        const base = slugify(`wiki-${key.replace(/\//g, '-')}`);
        let slug = base;
        let n = 2;
        while (usedWikiSlugs.has(slug)) slug = `${base}-${n++}`;
        usedWikiSlugs.add(slug);
        return slug;
      };
      const countDocs = (n) => n.children.reduce((acc, c) => acc + (c.type === 'doc' ? 1 : countDocs(c)), 0);

      /* 第一遍：为每个目录节点分配导览 slug */
      const assignSlugs = (node) => {
        for (const child of node.children) {
          if (child.type !== 'dir') continue;
          if (child.key) child.wikiSlug = wikiSlugOf(child.key);
          assignSlugs(child);
        }
      };
      assignSlugs(treeRoot);

      /* 第二遍：生成导览内容、插入树、登记文章记录 */
      const buildWiki = (node) => {
        for (const child of node.children) {
          if (child.type !== 'dir') continue;
          if (child.key) {
            const childDirs = child.children.filter((c) => c.type === 'dir');
            const ownDocs = child.children.filter((c) => c.type === 'doc' && !c.wiki);
            const parts = [`「${child.label}」目录共收录 ${ownDocs.length} 篇文档${childDirs.length ? `、${childDirs.length} 个子目录` : ''}。`, ''];
            if (childDirs.length) {
              parts.push('## 子目录', '');
              for (const d of childDirs) {
                parts.push(`- [${d.label}](#/${encodeURI(d.wikiSlug)}) · ${countDocs(d)} 篇`);
              }
              parts.push('');
            }
            parts.push('## 本目录文档', '');
            if (ownDocs.length) {
              parts.push('| 文档 | 日期 | 阅读时长 |', '| --- | --- | --- |');
              for (const d of ownDocs) {
                parts.push(`| [${d.title}](#/${encodeURI(d.slug)}) | ${d.date || '—'} | ${d.read || '—'} |`);
              }
              parts.push('');
            } else {
              parts.push('_本目录暂无直接文档，内容都在子目录中。_', '');
            }
            const wikiMd = parts.join('\n');
            const topKey = child.key.split('/')[0];
            wikiRecords.push({
              slug: child.wikiSlug,
              kind: 'blog',
              cat: topKey,
              catLabel: WS_DIR_LABEL[topKey] || topKey,
              title: `${child.label} · 导览`,
              desc: `「${child.label}」目录的文档导览`,
              date: '',
              side: '1 min',
              href: `/articles/${child.wikiSlug}.html`,
              text: wikiMd,
              html: mdMain.render(wikiMd),
              data: {
                title: `${child.label} · 导览`,
                summary: `「${child.label}」目录的文档导览`,
                date: '',
                read_time: '1 min',
                tags: [],
              },
              categoryLabel: WS_DIR_LABEL[topKey] || topKey,
            });
            child.children.unshift({
              type: 'doc',
              slug: child.wikiSlug,
              title: `${child.label} · 导览`,
              date: '',
              read: '1 min',
              kind: 'blog',
              wiki: true,
            });
          }
          buildWiki(child);
        }
      };
      buildWiki(treeRoot);
    }
    /* 导览文档纳入搜索索引 */
    docItems.push(...wikiRecords);
    const workspaceTree = jsonForScriptTag(treeRoot);

    /* 工作台搜索索引：构建期抽取纯文本，前端零请求匹配（含标题/分类/日期供结果面板展示）；
       单篇正文截断到 20000 字符，控制 workspace.html 体积（完整正文在文章整页里） */
    const SEARCH_TEXT_LIMIT = 20000;
    const KIND_LABEL_FULL = { product: '作品', blog: '长文' };
    const searchIndex = jsonForScriptTag(
      docItems.map((d) => ({
        slug: d.slug,
        kind: KIND_LABEL_FULL[d.kind] || d.kind,
        cat: d.cat || '',
        catLabel: d.catLabel || '',
        title: d.title,
        desc: d.desc,
        date: d.date,
        text: d.text.length > SEARCH_TEXT_LIMIT ? d.text.slice(0, SEARCH_TEXT_LIMIT) : d.text,
      }))
    );

    const workspaceHtml = applyTokens(loadTemplate('workspace.html'), {
      PROFILE_NAME: escHtml(profile.name),
      COPYRIGHT_NAME: escHtml(profile.copyright_name || profile.name),
      WORKSPACE_TREE: workspaceTree,
      SEARCH_INDEX: searchIndex,
      BUILD_META: escHtml(buildMeta),
    });
    fs.writeFileSync(path.join(DIR.dist, 'workspace.html'), workspaceHtml, 'utf8');

    /* -- 13.5 站务页：数据统计 / 更新日志 -- */
    log.step('生成数据统计与更新日志 …');

    const stats = computeStats(posts);

    const metricsHtml = [
      { label: '文章总数', value: stats.posts, sub: `另有 ${stats.drafts} 篇草稿未发布` },
      { label: '分类', value: stats.cats.length, sub: '按一级目录归并' },
      { label: '标签', value: stats.tags.length, sub: stats.tags.length ? `最高频：${stats.tags[0][0]} ${stats.tags[0][1]}` : '暂无标签' },
      {
        label: '累计字数',
        value: (stats.chars / 10000).toFixed(1),
        suffix: '万',
        sub: `${stats.chars.toLocaleString('en-US')} 字（去空白）`,
      },
      { label: '精选长文', value: stats.featured, sub: 'featured: true' },
      { label: '平均篇幅', value: stats.posts ? Math.round(stats.chars / stats.posts).toLocaleString('en-US') : 0, suffix: '字', sub: '每篇正文长度' },
    ]
      .map((m) => `<div class="metric">
        <p class="metric-label"><span class="dot"></span>${escHtml(m.label)}</p>
        <p class="metric-value">${escHtml(String(m.value))}${m.suffix ? `<small>${escHtml(m.suffix)}</small>` : ''}</p>
        <p class="metric-sub">${escHtml(m.sub)}</p>
      </div>`)
      .join('');

    const statsHtml = applyTokens(loadTemplate('stats.html'), {
      PROFILE_NAME: escHtml(profile.name),
      COPYRIGHT_NAME: escHtml(profile.copyright_name || profile.name),
      BUILD_META: escHtml(buildMeta),
      METRICS: metricsHtml,
      MONTH_CHART: renderMonthChart(stats.months),
      CAT_COUNT: String(stats.cats.length),
      CAT_RANK: renderRank(stats.cats, 10),
      TAG_COUNT: String(stats.tags.length),
      TAG_RANK: renderRank(stats.tags, 12),
      YEAR_RANK: renderRank(stats.years, 12),
      NO_DATE: String(stats.noDate),
    });
    fs.writeFileSync(path.join(DIR.dist, 'stats.html'), statsHtml, 'utf8');

    const gitGroups = readGitLog();
    const logBody = renderGitLog(gitGroups);
    const commitCount = gitGroups
      ? [...gitGroups.values()].reduce((n, arr) => n + arr.length, 0)
      : 0;

    const changelogHtml = applyTokens(loadTemplate('changelog.html'), {
      PROFILE_NAME: escHtml(profile.name),
      COPYRIGHT_NAME: escHtml(profile.copyright_name || profile.name),
      BUILD_META: escHtml(buildMeta),
      LOG_RANGE: gitGroups ? `最近 ${commitCount} 条提交 · ${gitGroups.size} 天` : '未读取到提交历史',
      LOG_BODY: logBody || '<p class="empty-state">没有读到 git 提交记录。</p>',
      LOG_NOTE: gitGroups
        ? '日志由 <code>git log</code> 在构建时读取，按日期倒序分组；类型前缀取自 Conventional Commits（feat / fix / docs / style / chore / content / refactor / test / perf）。'
        : '构建环境里没有可用的 <code>.git</code> 目录，读不到提交历史。本地 <code>npm run build</code> 正常；若在 CI 上部署，请把 checkout 的 <code>fetch-depth</code> 设为 0，否则只能拿到一条浅克隆记录。',
    });
    fs.writeFileSync(path.join(DIR.dist, 'changelog.html'), changelogHtml, 'utf8');

    /* -- 14. 文章整页：每篇长文 / 产品输出 dist/articles/<slug>.html -- */
    log.step('生成文章整页 dist/articles/*.html …');
    const tplArticle = loadTemplate('article.html');
    fs.mkdirSync(path.join(DIR.dist, 'articles'), { recursive: true });

    const renderArticlePage = (kind, item) => {
      const metaChips = [];
      let extra = '';

      if (kind === 'blog') {
        if (item.categoryLabel) metaChips.push(`<span class="doc-meta">${escHtml(item.categoryLabel)}</span>`);
        if (item.data.date) metaChips.push(`<span class="doc-meta">${escHtml(item.data.date)}</span>`);
        if (item.data.read_time) metaChips.push(`<span class="doc-meta">${escHtml(item.data.read_time)} 阅读</span>`);
        const tags = item.data.tags || [];
        if (tags.length) {
          extra = `<div class="article-tags">${tags.map((t) => `<span class="tag">#${escHtml(t)}</span>`).join('')}</div>`;
        }
      } else {
        if (item.data.status) metaChips.push(`<span class="doc-meta">${escHtml(item.data.status)}</span>`);
        const tech = item.data.tech_stack || [];
        const links = [
          extractUrl(item.data.demo_url) && { label: '在线体验', url: extractUrl(item.data.demo_url) },
          extractUrl(item.data.repo_url) && { label: '源码仓库', url: extractUrl(item.data.repo_url) },
        ].filter(Boolean);
        const pills = tech.map((t) => `<span class="chip">${escHtml(t)}</span>`).join('') +
          links.map((l) => `<a class="chip chip-link" href="${escAttr(l.url)}" target="_blank" rel="noopener noreferrer">${l.label} ↗</a>`).join('');
        if (pills) extra = `<div class="article-tags">${pills}</div>`;
      }

      return applyTokens(tplArticle, {
        PROFILE_NAME: escHtml(profile.name),
      COPYRIGHT_NAME: escHtml(profile.copyright_name || profile.name),
        TITLE: escHtml(item.data.title || 'Untitled'),
        DESCRIPTION: escHtml(item.data.summary || item.data.tagline || ''),
        KIND: kind,
        KIND_LABEL: KIND_LABEL[kind],
        META_CHIPS: metaChips.join(''),
        EXTRA_HEAD: extra,
        BODY: item.html,
        BUILD_META: escHtml(buildMeta),
      });
    };

    for (const p of posts) {
      fs.writeFileSync(path.join(DIR.dist, 'articles', `${p.slug}.html`), renderArticlePage('blog', p), 'utf8');
    }
    for (const w of wikiRecords) {
      fs.writeFileSync(path.join(DIR.dist, 'articles', `${w.slug}.html`), renderArticlePage('blog', w), 'utf8');
    }
    for (const p of products) {
      fs.writeFileSync(path.join(DIR.dist, 'articles', `${p.slug}.html`), renderArticlePage('product', p), 'utf8');
    }

    const elapsed = (performance.now() - started).toFixed(1);
    log.ok(`构建完成：dist/index.html + dist/workspace.html + articles ${posts.length + products.length + wikiRecords.length} 篇（${elapsed}ms）`);
    log.ok(`  作品 ${products.length} · 长文 ${posts.length} · 输出 ${((html.length + workspaceHtml.length) / 1024).toFixed(1)} KB`);
  } catch (err) {
    log.err(`构建失败：${err.message}`);
    if (err.stack) console.error(err.stack.split('\n').slice(0, 4).join('\n'));
    process.exit(1);
  }
}

main();
