const fs = require('node:fs');
const path = require('node:path');
const postcss = require('postcss');

// 새 그림이나 별도 레이아웃을 만들지 않고, 실제 빌드에 쓰인 미리보기와 규칙을 뽑습니다.
function startupStyles(css) {
  const tree = postcss.parse(css);
  tree.walkRules(rule => {
    if (rule.parent.name === 'keyframes') return;
    if (!/\.startup-|\[data-startup-|\.bg-startup-|\.sr-only\b/.test(rule.selector)
      && !rule.some(node => node.prop === '--font-startup-title')) rule.remove();
  });
  tree.walkAtRules(rule => {
    if (rule.name === 'font-face') {
      if (!rule.some(node => node.prop === 'font-family' && node.value.includes('__startupFont_'))) rule.remove();
    } else if (rule.name === 'keyframes') {
      if (!/^(startup-|village-)/.test(rule.params)) rule.remove();
    } else if (!rule.nodes?.length) rule.remove();
  });
  const critical = tree.toString();
  if (!critical.includes('--font-startup-title:') || !critical.includes('--startup-preview:')
    || !critical.includes('.bg-startup-illustration') || /<\/style/i.test(critical)) {
    throw new Error('STARTUP_STYLES_MISSING');
  }
  return critical;
}

function prepareHomeHtml(root, html) {
  const start = html.indexOf('<body');
  const head = html.slice(0, start);
  const body = html.slice(start);
  const baseStyle = head.match(/<style data-startup-base=""[^>]*>[^<]*<\/style>/)?.[0];
  const styles = [];
  const files = [];
  const links = head.replace(/<link rel="stylesheet" href="\/_next\/static\/css\/([a-z0-9-]+\.css)" data-precedence="next"\/>/g,
    (link, file) => {
      styles.push(link);
      files.push(fs.readFileSync(path.join(root, '.next/static/css', file), 'utf8'));
      return '<link rel="preload" as="style" href="/_next/static/css/' + file + '"/>';
    });
  const runtime = body.indexOf('<script src="/_next/');
  const name = body.indexOf('data-startup-household-name');
  if (start < 0 || !baseStyle || !styles.length || links.includes('rel="stylesheet"') || name < 0 || runtime < name) {
    throw new Error('STARTUP_HTML_INVALID');
  }
  // 전체 CSS는 head에서 병렬로 받되, 시작 화면 뒤에서 적용해 다음 앱 코드보다 먼저 준비합니다.
  const earlyHead = links.replace(baseStyle, '').replace('<link ', baseStyle + '<link ')
    .replace('</head>', () => '<style>' + startupStyles(files.join('\n')) + '</style></head>');
  return earlyHead + body.slice(0, runtime) + styles.join('') + body.slice(runtime);
}

module.exports = { prepareHomeHtml };
