// 一覧へ記事を追加するときは、index.html のカードとこの配列にファイル名を追加します。
const articles = [
  'signalr_webix_jet_complete_guide.md',
  'signalr_discussion_full_log.md',
  'note-article-technical-validation-plan-20261215.md',
  'technical-validation-plan-20261215.md'
];

const filename = new URLSearchParams(location.search).get('article');
if (filename) {
  const catalog = document.querySelector('#catalog');
  const view = document.querySelector('#view');
  const content = document.querySelector('#content');
  catalog.hidden = true;
  view.hidden = false;

  if (!articles.includes(filename)) {
    content.textContent = '指定された記事は見つかりませんでした。';
  } else {
    fetch(encodeURIComponent(filename))
      .then(response => {
        if (!response.ok) throw new Error('読み込みに失敗しました');
        return response.text();
      })
      .then(markdown => {
        if (window.marked && window.DOMPurify) {
          content.innerHTML = DOMPurify.sanitize(marked.parse(markdown));
        } else {
          const pre = document.createElement('pre');
          pre.style.whiteSpace = 'pre-wrap';
          pre.textContent = markdown;
          content.replaceChildren(pre);
        }
        const title = content.querySelector('h1');
        if (title) document.title = `${title.textContent} | Stock`;
      })
      .catch(() => {
        content.textContent = '記事を読み込めませんでした。ローカルで開く場合は、HTTP サーバーを使ってアクセスしてください。';
        const link = document.createElement('a');
        link.href = encodeURIComponent(filename);
        link.textContent = ' Markdown ファイルを直接開く';
        content.append(link);
      });
  }
}
