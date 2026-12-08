// Duotify Azure DevOps HTML Preview
// 在 Azure DevOps Repos 檔案頁的頁籤列（Contents / Preview / History…）右側加兩顆按鈕：
//   HTML 檔（.html / .htm）：
//   1. 完整預覽 (內嵌)：抓取原始檔、補上頁面 CSP nonce，
//      用 sandbox="allow-scripts"（不含 allow-same-origin）的 iframe 取代現有預覽區塊，
//      iframe 高度填滿頁籤列以下的視窗。
//   2. 完整預覽 (全螢幕)：把原始檔交給 background，開一個新視窗在擴充功能的 sandbox 頁面中渲染。
//   Markdown 檔（.md / .markdown）：
//   1. Markdown 預覽 (內嵌) / 2. Markdown 預覽 (全螢幕)：
//      用 md-core.js（marked + highlight.js + DOMPurify）把 Markdown 轉成 HTML，
//      再以 md-shell.js + md-theme.js 包成支援深淺色、側邊目錄、程式碼複製與 mermaid 的預覽文件，
//      之後走與 HTML 相同的兩種顯示路徑。相對路徑的圖片會透過 Git Items API 抓回來內嵌。
//   PDF 檔（.pdf）：
//   1. PDF 預覽 (內嵌) / 2. PDF 預覽 (全螢幕)：
//      以 octetStream 取回原始位元組，包成 application/pdf 的 blob: URL，
//      交給 Chrome 內建的 PDF 檢視器算繪（不引入 PDF.js：它需要 eval，內嵌模式的 CSP 跑不起來）。
//      PDF 的 iframe 刻意「不加 sandbox」：實測 sandbox（無 allow-same-origin）會讓內建檢視器載不起來，
//      而 PDF 由 PDFium 算繪、不執行 PDF 內嵌的 JavaScript、也不是 HTML（見「PDF」段落的完整說明）。
//   Excel（.xlsx）：
//   1. Excel 預覽 (內嵌) / 2. Excel 預覽 (全螢幕)：
//      以 octetStream 取回原始位元組，經 SheetJS（vendor/xlsx.full.min.js）解析、
//      xlsx-core.js（AdoXlsx）產出主題化的唯讀表格文件（多工作表頁籤、樣式、合併儲存格、凍結窗格）；
//      內嵌與 PDF 共用自製「Preview」頁籤機制，全螢幕走 sandbox 頁（輸出就是 HTML 文件）。
//   Word（.docx）：
//   1. Word 預覽 (內嵌) / 2. Word 預覽 (全螢幕)：
//      以 octetStream 取回原始位元組，經 docx-core.js（AdoDocx）產出「自帶渲染器」的高保真預覽文件——
//      docx-preview + JSZip 只在 sandbox 文件內執行（原始碼字串來自 docx-runtime.js），
//      依原稿還原樣式、表格框線、頁首頁尾、圖片與分頁；配色採紙張語意（跟著檔案）。
//   PowerPoint（.pptx）：
//   1. PowerPoint 預覽 (內嵌) / 2. PowerPoint 預覽 (全螢幕)：
//      以 octetStream 取回原始位元組，經 pptx-core.js（AdoPptx）產出「自帶渲染器」的高保真預覽文件——
//      @aiden0z/pptx-renderer 只在 sandbox 文件內執行（原始碼字串來自 pptx-runtime.js），
//      投影片依原稿還原圖形、文字、圖片、表格、圖表與 SmartArt；配色採紙張語意（跟著檔案）。
//
// 工作項目附件（Boards）：附件預覽對話框遇到 .html / .htm / .md / .markdown 附件時，直接在對話框內顯示渲染後的內容
//   （ADO 原本只顯示原始碼），標題列可切回原始碼（見「工作項目附件」段落）。
//
// 開啟支援的檔案（.html / .htm / .md / .markdown / .pdf / .xlsx / .docx / .pptx）時，內嵌預覽會自動啟用、不必按按鈕（見 maybeAutoPreview）；
// 兩顆按鈕保留，用來重開預覽或改用全螢幕。
// 預覽內點擊指向 repo 文件的連結會「就地換頁」（不開新分頁），瀏覽器上一頁 / 前進逐頁可用，像真的在逛網站；
// 每份文件左上角另有「← 上一頁」小圓鈕（見「就地換頁」段落）。

(() => {
  // 單一實例：同一個分頁可能同時跑好幾份本腳本——商店版與開發中的 unpacked 版同時啟用、或另裝了 Tampermonkey 版。
  // 各份的 isolated world 互不相通，按鈕與 Preview 頁籤靠 id / 屬性去重看起來只有一組，
  // 但每份都會各自自動預覽，畫面上就疊出兩個預覽 iframe。所以用 DOM（各 world 共用）上的標記搶先登記，
  // 後到的那份整個不啟動。Tampermonkey 版使用同一個標記。
  const OWNER_ATTR = 'data-ado-html-preview-owner';
  const ownerRoot = document.documentElement;
  if (ownerRoot.hasAttribute(OWNER_ATTR)) {
    console.info(`[Azure DevOps HTML Preview] 已有另一份預覽腳本在執行（${ownerRoot.getAttribute(OWNER_ATTR)}），這一份（${chrome.runtime.id}）不啟動`);
    return;
  }
  ownerRoot.setAttribute(OWNER_ATTR, `extension:${chrome.runtime.id}`);

  const WRAP_ID = '__ado_js_preview_wrap';
  const FRAME_ATTR = 'data-ado-js-preview';
  const ATT_FRAME_ATTR = 'data-ado-att-preview'; // 工作項目附件預覽的 iframe（與 repo 檔的內嵌預覽分開管理）
  const message = (key, substitution) => chrome.i18n.getMessage(key, substitution);
  const PREVIEW_FORMATS = {
    html: 'Html',
    md: 'Markdown',
    pdf: 'Pdf',
    xlsx: 'Excel',
    docx: 'Word',
    pptx: 'PowerPoint',
  };
  const LABELS = Object.fromEntries(Object.entries(PREVIEW_FORMATS).map(([kind, format]) => {
    const name = message(`previewName${format}`);
    return [kind, {
      inline: message('btnInlinePreview', name),
      inlineTitle: message(`previewTooltip${format}Inline`),
      window: message('btnFullScreenPreview', name),
      windowTitle: message(`previewTooltip${format}FullScreen`),
      windowSuffix: name,
    }];
  }));
  const LOADING_LABEL = message('previewLoading');
  // 擴充功能重新載入後，舊頁面的擴充功能 API 可能已失效，先取好重新整理的提示。
  const EXTENSION_UPDATED_LABEL = message('previewRetry', message('previewExtensionUpdated'));
  const MERMAID_URL = chrome.runtime.getURL('vendor/mermaid.min.js');

  // 檔案類型：HTML（.html / .htm）、Markdown（.md / .markdown）、PDF（.pdf）、Excel（.xlsx）、Word（.docx）與 PowerPoint（.pptx）；其他檔案不支援預覽
  const kindOf = (path) => (/\.html?$/i.test(path) ? 'html' : /\.(md|markdown)$/i.test(path) ? 'md' : /\.pdf$/i.test(path) ? 'pdf' : /\.xlsx$/i.test(path) ? 'xlsx' : /\.docx$/i.test(path) ? 'docx' : /\.pptx$/i.test(path) ? 'pptx' : null);

  function parseLocation() {
    // 兩種網址：
    //   /{org}/{project}/_git/{repo}?path=/x.html&version=GBbranch
    //   /{org}/_git/{repo}?path=/x.html            ← 專案名稱與 repo 同名時 Azure DevOps 會省略專案段
    // 後者的 REST API 仍需要專案段，實測用 repo 名當專案名可正常取得檔案（org 層級不帶專案會回 400）。
    // 結尾的 repo 段後不能再有路徑段：PR / commit 等頁面（/_git/{repo}/pullrequest/123?path=/x.html）
    // 也會帶 path= 參數，但那些頁面沒有可取代的預覽區塊，不是本擴充功能的對象。
    const m = location.pathname.match(/^\/([^/]+)(?:\/([^/]+))?\/_git\/([^/?#]+)\/?$/);
    if (!m) return null;
    const qs = new URLSearchParams(location.search);
    const path = qs.get('path');
    if (!path) return null;
    const kind = kindOf(path);
    if (!kind) return null;
    const version = qs.get('version') || currentBranchVersion();
    const repo = decodeURIComponent(m[3]);
    const project = m[2] ? decodeURIComponent(m[2]) : repo;
    return { org: m[1], project, repo, path, version, kind };
  }

  // 網址沒有 version= 時，Azure DevOps 顯示的是使用者上次瀏覽的分支（不一定是 repo 預設分支），
  // 但 API 不帶版本會用預設分支 → 檔案只存在於其他分支時回 404。改讀版本選擇器上顯示的分支。
  // 選 tag / commit 時 ADO 一定會把 GT / GC 寫進網址，所以這裡只需處理分支（OpenSource 圖示）。
  function currentBranchVersion() {
    const icon = document.querySelector('.artifact-dropdown-icon.ms-Icon--OpenSource');
    const name = icon?.closest('button')?.textContent.trim();
    return name ? `GB${name}` : '';
  }

  // format：主 HTML 用 text；其他資源一律用 octetStream——text 會把二進位檔（png/jpg）當文字轉碼而損毀
  function rawUrl({ org, project, repo, path, version }, format = 'text') {
    const p = new URLSearchParams({
      path,
      includeContent: 'true',
      // 與 ADO 自己的請求一致：LFS 追蹤的檔案回傳實際內容，而不是 LFS 指標檔；一般檔案結果不變
      resolveLfs: 'true',
      'api-version': '7.1',
      '$format': format,
    });
    // version=GBbranch / GTtag / GCcommit
    if (version.length > 2) {
      const type = { GB: 'branch', GT: 'tag', GC: 'commit' }[version.slice(0, 2)];
      if (type) {
        p.set('versionDescriptor.version', version.slice(2));
        p.set('versionDescriptor.versionType', type);
      }
    }
    return `${location.origin}/${org}/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repo)}/items?${p}`;
  }

  // 主檔（HTML 或 Markdown）以 text 格式取回
  async function fetchSource(info) {
    const res = await fetch(rawUrl(info), { credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  }

  // ---------- PDF ----------
  // PDF（.pdf）不組預覽文件，直接把原始位元組包成 application/pdf 的 blob: URL，
  // 內嵌與全螢幕都交給 Chrome 內建的 PDF 檢視器（PDFium）算繪：
  //   - 不引入 PDF.js：它需要 eval / new Function，內嵌模式繼承 dev.azure.com 的 CSP（沒有 unsafe-eval）跑不起來，
  //     只有全螢幕可用；內建檢視器不受此限，且自帶搜尋、縮圖、列印、表單等完整功能。
  //   - 安全：blob 明確指定 application/pdf，瀏覽器一律走 PDF 檢視器；PDF 不是可執行的文件，
  //     PDFium 不執行 PDF 內嵌的 JavaScript，內容有誤也只會得到 PDF 解析錯誤，不會變成可執行腳本的 HTML。
  //     也因為如此，PDF 的 iframe 不加 sandbox：實測 sandbox（無 allow-same-origin）時內建檢視器載不起來
  //     （blob URL 與直接 URL 皆然）。這是 PDF 專屬的例外，HTML / Markdown 的 sandbox 規則完全不變。
  //   - 一律以 octetStream 取回（text 會把二進位轉碼損毀）；blob URL 建立後不 revoke（與 navUrls 同政策）。
  async function fetchBinary(info) {
    const res = await fetch(rawUrl(info, 'octetStream'), { credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.blob();
  }

  const pdfBlobUrl = (blob) => URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));

  // xlsx（.xlsx）：經 xlsx-core.js 的 AdoXlsx 產出主題化的唯讀預覽文件（HTML）。
  // 與 Markdown 一樣是完整 HTML 文件：內嵌用 sandbox iframe、全螢幕走 sandbox 頁，兩者共用同一份輸出。
  async function buildXlsxDocument(info, nonce) {
    const buf = await (await fetchBinary(info)).arrayBuffer();
    return AdoXlsx.buildDocument({
      arrayBuffer: buf,
      fileName: info.path.split('/').pop(),
      theme: adoTheme(),
      nonce,
    });
  }

  // docx（.docx）：經 docx-core.js 的 AdoDocx 產出「自帶渲染器」的高保真預覽文件（HTML）。
  // 渲染引擎（docx-preview / JSZip）在 sandbox 文件內執行，配色採紙張語意（跟著檔案）。
  async function buildDocxDocument(info, nonce) {
    const buf = await (await fetchBinary(info)).arrayBuffer();
    return AdoDocx.buildDocument({
      arrayBuffer: buf,
      fileName: info.path.split('/').pop(),
      theme: adoTheme(),
      nonce,
    });
  }

  // pptx（.pptx）：經 pptx-core.js 的 AdoPptx 產出「自帶渲染器」的高保真預覽文件（HTML）。
  // 渲染引擎（@aiden0z/pptx-renderer）在 sandbox 文件內執行，配色採紙張語意（跟著檔案）。
  async function buildPptxDocument(info, nonce) {
    const buf = await (await fetchBinary(info)).arrayBuffer();
    return AdoPptx.buildDocument({
      arrayBuffer: buf,
      fileName: info.path.split('/').pop(),
      theme: adoTheme(),
      nonce,
    });
  }

  // ---------- 相對路徑資源內嵌 ----------
  // sandbox iframe 裡的相對網址會解析到 Azure DevOps 的頁面網址而不是 repo 檔案，
  // 所以 <script src="viewer.js">、<link rel="stylesheet" href="x.css">、<img src="a.png"> 全部載不到。
  // 做法：在渲染前用同一個 Git Items API 把這些同 repo 的相對資源抓回來，直接內嵌成
  // <script>…</script>、<style>…</style> 與 data: URL。
  // 限制：這裡只處理靜態標籤；執行期才出現的 <img> 由 lazyImageScript 按需載入（見下方）。
  //       CSS 內的 url()、腳本在執行期 fetch 的檔案（例如 PDF.js 的 worker 與 .pdf）仍無法取得。
  const ASSET_LIMIT = 60;            // 最多內嵌幾個資源
  const ASSET_MAX_BYTES = 8 * 1024 * 1024;
  // 全螢幕模式的體積上限：整份 HTML 要放進 chrome.storage.session（配額 10 MB）。
  //   ASSET_TOTAL_BYTES：資源原始位元組加總（base64 後 ×1.33）的上限，再扣掉主檔本身的大小；
  //   超過的資源保留原樣不內嵌。內嵌模式的 srcdoc 沒有這個限制，不套用。
  //   PAYLOAD_MAX_BYTES：最終序列化後的 HTML 上限（留餘裕給 JSON 與標題），超過就直接報錯，
  //   不送給 background 以免 storage 寫入失敗後才出現不明錯誤。
  const ASSET_TOTAL_BYTES = 6 * 1024 * 1024;
  const PAYLOAD_MAX_BYTES = 9.5 * 1024 * 1024;
  const byteSize = (s) => new Blob([s]).size;

  function isRelativeRef(ref) {
    return !!ref && !/^[a-z][a-z0-9+.-]*:/i.test(ref) && !ref.startsWith('//') && !ref.startsWith('#') && !ref.startsWith('data:');
  }

  // 檔案所在的 repo 目錄（一律以 / 開頭、以 / 結尾）。網址的 path= 若漏了開頭的 /（?path=docs/x.md），
  // 'https://repo.invalid' + 'docs/' 會變成主機名 repo.invaliddocs、整段目錄消失，所以先補上
  function repoDir(path) {
    return (path.startsWith('/') ? path : `/${path}`).replace(/[^/]*$/, '');
  }

  // 把相對路徑換算成 repo 內的絕對路徑（處理 ../ 與 ./），並去掉 query / hash
  function resolveRepoPath(ref, info) {
    const dir = repoDir(info.path);
    const clean = ref.split('#')[0].split('?')[0];
    return decodeURIComponent(new URL(clean, 'https://repo.invalid' + dir).pathname);
  }

  const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp', ico: 'image/x-icon', bmp: 'image/bmp' };

  // 先只抓回 blob（檢查單檔上限），轉成文字 / data: URL 是另一步，讓總量上限能在轉 base64 之前判斷
  async function fetchAssetBlob(info, repoPath) {
    const res = await fetch(rawUrl({ ...info, path: repoPath }, 'octetStream'), { credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    if (blob.size > ASSET_MAX_BYTES) throw new Error('too large');
    return { blob, contentType: res.headers.get('content-type') || '' };
  }

  async function assetValue({ blob, contentType }, repoPath, asText) {
    if (asText) return blob.text();
    // 回應的 content-type 形如 image/png; api-version=7.1，只取主型別
    const ext = (repoPath.split('.').pop() || '').toLowerCase();
    const mime = MIME[ext] || (contentType || 'application/octet-stream').split(';')[0].trim();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return `data:${mime};base64,${btoa(bin)}`;
  }

  // ---------- 執行期圖片（按需載入） ----------
  // 靜態 <img> 在渲染前就已內嵌，但許多網頁的圖片是 JS 執行期才用 innerHTML / .src 產生的，
  // 渲染前的靜態掃描看不到。iframe 內會注入 lazyImageScript：發現相對路徑的 <img> 且進入視窗附近時，
  // 向父頁面送 ado-asset-request，由這裡抓回 data: URL 後以 ado-asset-response 回傳。
  // 只服務圖片副檔名：請求來自不受信任的網頁腳本，不能讓它藉此讀取 repo 內任意檔案。
  const IMAGE_EXT = new RegExp(`\\.(${Object.keys(MIME).join('|')})$`, 'i');

  async function fetchImageDataUrl(info, ref) {
    const repoPath = resolveRepoPath(ref, info);
    if (!IMAGE_EXT.test(repoPath)) throw new Error('not an image');
    return assetValue(await fetchAssetBlob(info, repoPath), repoPath, false);
  }

  function replyAsset(target, ref, info) {
    // sandbox iframe 的 origin 為 null，targetOrigin 只能用 '*'
    fetchImageDataUrl(info, ref).then(
      (value) => target.postMessage({ type: 'ado-asset-response', ref, value }, '*'),
      (e) => target.postMessage({ type: 'ado-asset-response', ref, error: String(e?.message || e) }, '*'),
    );
  }

  // opts.totalBytes：所有資源原始位元組加總的上限（只有全螢幕模式需要，見 ASSET_TOTAL_BYTES）；
  // 省略 = 不限制總量（內嵌模式）。
  async function inlineRelativeAssets(html, info, opts = {}) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    if (doc.querySelector('base[href]')) return html; // 作者自己指定了 base，尊重它

    const jobs = [];
    const take = (el) => {
      if (jobs.length >= ASSET_LIMIT) return false;
      jobs.push(el);
      return true;
    };
    for (const el of doc.querySelectorAll('script[src]')) {
      if (isRelativeRef(el.getAttribute('src'))) take(el);
    }
    for (const el of doc.querySelectorAll('link[rel~="stylesheet"][href]')) {
      if (isRelativeRef(el.getAttribute('href'))) take(el);
    }
    for (const el of doc.querySelectorAll('img[src]')) {
      if (isRelativeRef(el.getAttribute('src'))) take(el);
    }
    if (!jobs.length) return html;

    // 處理順序：腳本與樣式表（缺了整個網頁就壞）優先於圖片，同類之間依 DOM 順序。
    // 有總量上限（全螢幕模式）時依此順序「逐一」抓取，剩餘額度不夠就不再抓、也不轉 base64，
    // 避免先把幾十個大圖全部下載進記憶體才發現要丟掉；沒有上限（內嵌模式）時平行抓取。
    const items = jobs.map((el) => {
      const tag = el.tagName.toLowerCase();
      return { el, tag, ref: el.getAttribute(tag === 'link' ? 'href' : 'src') };
    }).sort((a, b) => (a.tag === 'img' ? 1 : 0) - (b.tag === 'img' ? 1 : 0));
    const budgeted = opts.totalBytes != null;
    let remaining = budgeted ? opts.totalBytes : Infinity;
    const load = async (r) => {
      try {
        if (budgeted && remaining <= 0) throw new Error('total asset budget exceeded');
        const repoPath = resolveRepoPath(r.ref, info);
        const fetched = await fetchAssetBlob(info, repoPath);
        // 一旦有資源放不進剩餘額度就視為額度用盡：後面（優先序更低）的資源直接略過，不再逐一下載後丟棄
        if (budgeted && fetched.blob.size > remaining) { remaining = 0; throw new Error('total asset budget exceeded'); }
        remaining -= fetched.blob.size;
        r.value = await assetValue(fetched, repoPath, r.tag !== 'img');
      } catch (e) {
        r.error = String(e && e.message || e);
      }
    };
    if (budgeted) { for (const r of items) await load(r); } else { await Promise.all(items.map(load)); }
    for (const r of items) {
      const { el, tag, ref } = r;
      if (r.error) { el.setAttribute('data-inline-failed', r.error); continue; } // 抓不到就保留原樣，不影響其他資源
      if (tag === 'script') {
        const inline = doc.createElement('script');
        for (const a of el.attributes) if (a.name !== 'src') inline.setAttribute(a.name, a.value);
        inline.setAttribute('data-inlined-from', ref);
        // 內嵌後 JS 原始碼裡若含 </script 會提前結束標籤，改寫成 <\/script（字串語意不變）
        inline.textContent = r.value.replace(/<\/script/gi, '<\\/script');
        el.replaceWith(inline);
      } else if (tag === 'link') {
        const style = doc.createElement('style');
        style.setAttribute('data-inlined-from', ref);
        if (el.media) style.setAttribute('media', el.media);
        style.textContent = r.value.replace(/<\/style/gi, '<\\/style');
        el.replaceWith(style);
      } else {
        el.setAttribute('src', r.value);
      }
    }

    const doctype = doc.doctype ? `<!DOCTYPE ${doc.doctype.name}>` : '<!DOCTYPE html>';
    return doctype + '\n' + doc.documentElement.outerHTML;
  }

  function getNonce() {
    // nonce 屬性在 DOM 中會被隱藏，但 .nonce property 仍可讀
    for (const s of document.querySelectorAll('script')) {
      if (s.nonce) return s.nonce;
    }
    return '';
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const escapeAttr = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // 注入到預覽 HTML 尾端的連結修正腳本。
  // 問題：在 sandbox iframe 裡點 <a href="#x"> 會被解析成「父頁面網址#x」，整個 iframe 會被導去載入 Azure DevOps 頁面，
  //       看起來就像預覽壞掉、JS 沒在跑（console 會出現一堆 ms.vss-*.min.js 的錯誤）。
  // 做法：攔截所有連結點擊——
  //   - #錨點：交給 jumpTo——blob: 文件（內嵌 / userscript）的 fragment 導覽會被 Chrome 擋下，改成自己捲動＋replaceState＋補發 hashchange；其他（全螢幕 sandbox.html）照常用 location.hash
  //   - 相對路徑的支援格式（.html / .htm / .md / .markdown）：送 ado-nav-request 給父頁面「就地換頁」，
  //     不開新分頁，就像真的在逛網站
  //   - 其他相對路徑（../docs/x.png）：換算成 repo 內路徑，在新分頁開啟對應的 Azure DevOps 檔案
  //   - 絕對網址：在新分頁開啟
  //   新分頁需要 sandbox 的 allow-popups-to-escape-sandbox 才不會被 sandbox 限制。
  // 另外注入「← 上一頁」小圓鈕（nav > 0 才顯示）：popup 型視窗沒有工具列，需要一個看得見的回上一頁入口；
  // 點它與瀏覽器上一頁走同一條歷史（由父頁面呼叫 history.back()，見「就地換頁」段落）。
  function linkFixScript(info, nonce, nav, hash) {
    // JSON.stringify 不會跳脫 <，網址裡的路徑 / 分支名若含 </script> 會提前結束這段 script；統一改寫成 \u003c
    // info.project / info.repo 是解碼後的名稱（可能含空白、中文），組網址時要各自編碼（與 rawUrl 一致）
    const cfg = JSON.stringify({
      repoUrl: `${location.origin}/${info.org}/${encodeURIComponent(info.project)}/_git/${encodeURIComponent(info.repo)}`,
      dir: repoDir(info.path),
      version: info.version,
      nav,
      hash: hash || '',
    }).replace(/</g, '\\u003c');
    return `<script nonce="${escapeAttr(nonce)}">(function(){
var cfg=${cfg};
var DOC_RE=/\\.(html?|md|markdown)$/i;
// blob: 預覽文件跑在 sandbox（opaque origin）裡，Chrome 會靜默擋下它的 fragment 導覽：原生點擊 #x 與
// location.hash=… 都不換網址、不捲動、不觸發 hashchange（全螢幕的 sandbox.html 不是 blob:，不受影響）。
// 所以這類文件改為自己捲到目標，並以 replaceState 更新網址、補發 hashchange，讓依賴 location.hash 的網頁腳本照常運作。
// 判斷條件是「blob: 且 origin 為 null（sandbox）」：未 sandbox 的 blob: 文件原生導覽正常，維持原生行為。
var HASH_BLOCKED=location.protocol==='blob:'&&window.origin==='null';
function findFrag(f){
  var d=f;try{d=decodeURIComponent(f);}catch(_e){}
  var el=document.getElementById(f)||document.getElementById(d);if(el)return el;
  var n=document.getElementsByName(d);for(var i=0;i<n.length;i++)if(n[i].tagName==='A')return n[i];
  return null;
}
function jumpTo(href){
  var f=href.slice(1),oldURL=location.href;
  try{history.replaceState(history.state,'',href);}catch(_e){}
  var el=findFrag(f);
  if(el)el.scrollIntoView();else if(f===''||f.toLowerCase()==='top')window.scrollTo(0,0);
  if(location.href!==oldURL){try{window.dispatchEvent(new HashChangeEvent('hashchange',{oldURL:oldURL,newURL:location.href}));}catch(_e){}}
}
// 錨點在冒泡的最後（window）才處理：網頁把 <a href="#"> 當按鈕、自己 preventDefault 或 stopPropagation 時不介入
if(HASH_BLOCKED)window.addEventListener('click',function(e){
  if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;
  var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(!a)return;
  var href=a.getAttribute('href')||'';if(href.charAt(0)!=='#')return;
  e.preventDefault();jumpTo(href);
});
// 回傳 {path,hash}（repo 內的相對路徑）或 {url}（絕對網址）或 null（#錨點、javascript: 等交回原本的處理）
function resolve(a){
  var href=a.getAttribute('href')||'';
  if(href.charAt(0)==='#'||/^(javascript|mailto|tel|data|blob):/i.test(href))return null;
  if(/^[a-z][a-z0-9+.-]*:/i.test(href)||href.indexOf('//')===0)return {url:href};
  var parts=href.split('#');
  var path=decodeURIComponent(new URL(parts[0],'https://repo.invalid'+cfg.dir).pathname);
  return {path:path,hash:parts[1]||''};
}
function adoUrl(r){
  var q=new URLSearchParams({path:r.path});
  if(cfg.version)q.set('version',cfg.version);
  if(DOC_RE.test(r.path))q.set('_a','preview');
  return cfg.repoUrl+'?'+q.toString()+(r.hash?'#'+r.hash:'');
}
function findLink(e){return e.target&&e.target.closest?e.target.closest('a[href]'):null;}
document.addEventListener('click',function(e){
  if(e.defaultPrevented)return;
  var a=findLink(e);if(!a)return;
  var href=a.getAttribute('href')||'';
  var modified=e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey;
  if(href.charAt(0)==='#'){if(modified||HASH_BLOCKED)return;e.preventDefault();location.hash=href;return;}
  var r=resolve(a);if(r===null)return;
  // Ctrl / ⌘ / Shift 點擊：把 href 改寫成 repo 內對應的網址後交給瀏覽器，保留原生的「在新分頁 / 新視窗開啟」行為
  if(modified){a.setAttribute('href',r.url||adoUrl(r));a.setAttribute('target','_blank');a.setAttribute('rel','noopener');return;}
  // 支援格式的文件：就地換頁（父頁面組好新文件後導覽預覽 iframe），不開新分頁
  if(r.path&&DOC_RE.test(r.path)){
    e.preventDefault();e.stopPropagation();
    window.parent.postMessage({type:'ado-nav-request',path:r.path,hash:r.hash,from:cfg.nav},'*');
    return;
  }
  e.preventDefault();
  window.open(r.url||adoUrl(r),'_blank','noopener');
},true);
// 中鍵點擊是 auxclick（不會觸發 click），一樣先把 href 改寫成 repo 內的網址再讓瀏覽器在新分頁開啟
document.addEventListener('auxclick',function(e){
  if(e.button!==1)return;
  var a=findLink(e);if(!a)return;
  var r=resolve(a);if(r)a.setAttribute('href',r.url||adoUrl(r));
},true);
// 換頁過來帶有錨點時（x.md#install 之類的連結）捲到目標
if(cfg.hash){
  var go=function(){
    var el=findFrag(cfg.hash);
    if(el&&el.scrollIntoView)el.scrollIntoView();
  };
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',go);else go();
}
// ← 上一頁：與瀏覽器上一頁走同一條歷史（由父頁面呼叫 history.back()），不會再多堆一筆紀錄
if(cfg.nav>0){
  var b=document.createElement('button');
  b.type='button';
  b.title='上一頁（回到上一份文件）';
  b.textContent='←';
  b.setAttribute('style','position:fixed;top:10px;left:10px;z-index:2147483647;width:30px;height:30px;padding:0;border-radius:50%;border:1px solid rgba(0,0,0,.2);background:rgba(255,255,255,.85);color:#333;font:16px/1 system-ui,sans-serif;cursor:pointer;opacity:.45;box-shadow:0 1px 4px rgba(0,0,0,.2)');
  b.addEventListener('mouseenter',function(){b.style.opacity='1';});
  b.addEventListener('mouseleave',function(){b.style.opacity='.45';});
  b.addEventListener('click',function(e){e.preventDefault();e.stopPropagation();window.parent.postMessage({type:'ado-nav-back',from:cfg.nav},'*');});
  var mount=function(){document.body.appendChild(b);};
  if(document.body)mount();else document.addEventListener('DOMContentLoaded',mount);
}
})();<\/script>`;
  }

  // 注入到預覽 HTML 尾端的「相對路徑圖片按需載入」腳本（與 fetchImageDataUrl 成對）。
  // 對象是執行期才出現的 <img>（含 innerHTML 塞入、事後改 src）：
  //   - 登記 src 為相對路徑的 <img>，用 IntersectionObserver 等它進入視窗附近（400px）才向父頁面要圖，
  //     display:none 或捲到很遠的圖不會下載；沒有 IntersectionObserver 時立刻要
  //   - 同一個路徑只問一次（cache / waiting），失敗也記錄起來不重試，並在 img 標上 data-ado-img-failed
  //   - 父頁面的回應端：內嵌模式是 content script，全螢幕模式是 preview.js（再經 background 轉給來源分頁）
  // 瀏覽器會先拿相對網址對照父頁面網址發出一個無效請求（回傳 ADO 頁面而非圖片），無法避免，只是浪費一次請求。
  function lazyImageScript(nonce, nav) {
    return `<script nonce="${escapeAttr(nonce)}">(function(){
var cache=new Map();   // ref → data URL；null 代表失敗
var waiting=new Map(); // ref → 等待回應的 <img> 陣列
var tracked=new WeakMap(); // img → 登記時的 src 屬性值
function isRel(r){return !!r&&!/^[a-z][a-z0-9+.-]*:/i.test(r)&&r.indexOf('//')!==0&&r.charAt(0)!=='#';}
function apply(img,ref,v){
  if(tracked.get(img)!==ref||img.getAttribute('src')!==ref)return; // 等待期間網頁已改掉 src
  tracked.delete(img);
  if(v)img.setAttribute('src',v);else img.setAttribute('data-ado-img-failed','1');
}
function request(img){
  var ref=tracked.get(img);if(ref==null)return;
  if(cache.has(ref)){apply(img,ref,cache.get(ref));return;}
  var list=waiting.get(ref);
  if(list){list.push(img);return;}
  waiting.set(ref,[img]);
  window.parent.postMessage({type:'ado-asset-request',ref:ref,from:${nav}},'*');
}
var io=typeof IntersectionObserver==='function'?new IntersectionObserver(function(es){
  es.forEach(function(e){if(e.isIntersecting){io.unobserve(e.target);request(e.target);}});
},{rootMargin:'400px'}):null;
function handle(img){
  var ref=img.getAttribute('src');
  if(!isRel(ref)){tracked.delete(img);return;}
  if(tracked.get(img)===ref)return;
  tracked.set(img,ref);
  if(cache.has(ref)){apply(img,ref,cache.get(ref));return;}
  if(io)io.observe(img);else request(img);
}
function scan(n){
  if(n.nodeType!==1)return;
  if(n.tagName==='IMG')handle(n);
  [].forEach.call(n.querySelectorAll('img'),handle);
}
window.addEventListener('message',function(ev){
  var d=ev.data;
  if(ev.source!==window.parent||!d||d.type!=='ado-asset-response')return;
  var list=waiting.get(d.ref)||[];waiting.delete(d.ref);
  var v=typeof d.value==='string'?d.value:null;
  if(!v)console.warn('[Azure DevOps HTML Preview] 無法載入圖片 '+d.ref+'：'+(d.error||'unknown'));
  cache.set(d.ref,v);
  list.forEach(function(img){apply(img,d.ref,v);});
});
new MutationObserver(function(ms){
  ms.forEach(function(m){
    if(m.type==='attributes'){if(m.target.tagName==='IMG')handle(m.target);}
    else[].forEach.call(m.addedNodes,scan);
  });
}).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['src']});
scan(document.documentElement);
})();<\/script>`;
  }

  // ---------- HTML 標籤掃描（只認「真的標籤」） ----------
  // 補 nonce、找 </body> 都不能用整份字串的 regex：JS 字串常值（"<script>…"、'</body>'）、註解、屬性值裡的
  // 同樣字樣會被誤改，例如把 "<script>" 改成 "<script nonce="…">" 會在字串中插入未跳脫的引號，整段腳本 SyntaxError。
  // 這裡依 HTML tokenizer 的規則逐一掃過標籤：略過註解、<!doctype> / <?…> / bogus comment、屬性值（含引號內的 >），
  // 以及 script / style / textarea / title 等 raw text / RCDATA 元素的內容（直接跳到對應的結束標籤）。
  // 原始字串不重新序列化，doctype、空白與作者的寫法完全保留。
  // onTag({ end, name, start, nameEnd })：end＝結束標籤、name＝小寫標籤名、start＝'<' 的位置、nameEnd＝標籤名之後的位置。
  // 限制：script 內的「double escaped」寫法（<!--<script>…</script>-->）視為一般內容，svg / math 內的 style / title 也一律當 raw text；
  //       兩者在實務的預覽檔中不會遇到。
  const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript']);
  const isAsciiAlpha = (ch) => !!ch && /^[a-z]$/i.test(ch);
  const isHtmlSpace = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';

  function scanHtmlTags(html, onTag) {
    const n = html.length;
    let i = 0;
    let foreign = 0; // <svg> / <math> 巢狀層數：只有在這兩者內，/> 才會真的自閉合（例如 <svg><title/></svg>）
    while ((i = html.indexOf('<', i)) !== -1) {
      if (html.startsWith('<!--', i)) {
        // <!--> 與 <!---> 是空註解；其餘到 --> 為止（--!> 也算結尾），沒有結尾就到文件尾
        if (html[i + 4] === '>') { i += 5; continue; }
        if (html.startsWith('->', i + 4)) { i += 6; continue; }
        const re = /--!?>/g;
        re.lastIndex = i + 4;
        const m = re.exec(html);
        i = m ? m.index + m[0].length : n;
        continue;
      }
      const next = html[i + 1];
      if (next === '!' || next === '?' || (next === '/' && !isAsciiAlpha(html[i + 2]))) {
        // <!doctype …>、<![CDATA[…]>、<?…>、</ 後面不是字母：都到下一個 > 為止
        const gt = html.indexOf('>', i + 2);
        i = gt < 0 ? n : gt + 1;
        continue;
      }
      const end = next === '/';
      const ns = i + (end ? 2 : 1);
      if (!isAsciiAlpha(html[ns])) { i += 1; continue; } // "<" 後面不是字母：一般文字
      let j = ns;
      while (j < n && !isHtmlSpace(html[j]) && html[j] !== '/' && html[j] !== '>') j++;
      const name = html.slice(ns, j).toLowerCase();
      const nameEnd = j;
      let selfClosing = false;
      // 屬性：名稱、= 與值（引號內的 > 不結束標籤；未加引號的值到空白或 > 為止）
      while (j < n && html[j] !== '>') {
        if (isHtmlSpace(html[j])) { j++; continue; }
        if (html[j] === '/') { selfClosing = html[j + 1] === '>'; j++; continue; }
        selfClosing = false;
        j++; // 屬性名的第一個字元（可以是 =）
        while (j < n && !isHtmlSpace(html[j]) && html[j] !== '/' && html[j] !== '>' && html[j] !== '=') j++;
        while (j < n && isHtmlSpace(html[j])) j++;
        if (html[j] !== '=') continue;
        j++;
        while (j < n && isHtmlSpace(html[j])) j++;
        const q = html[j];
        if (q === '"' || q === "'") {
          const k = html.indexOf(q, j + 1);
          j = k < 0 ? n : k + 1;
        } else {
          while (j < n && !isHtmlSpace(html[j]) && html[j] !== '>') j++;
        }
      }
      if (j >= n) break; // 標籤到文件尾都沒有 >：瀏覽器會整個丟棄，不算標籤
      onTag({ end, name, start: i, nameEnd });
      i = j + 1;
      if (name === 'svg' || name === 'math') {
        if (end) { if (foreign > 0) foreign--; } else if (!selfClosing) foreign++;
        continue;
      }
      if (!end && name === 'plaintext') break;
      if (!end && RAW_TEXT_TAGS.has(name) && !(foreign > 0 && selfClosing)) {
        // 內容是純文字：跳到對應的結束標籤（</name 後接空白、/ 或 >），其間的 "<script" / "</body>" 都只是文字
        const re = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'gi');
        re.lastIndex = i;
        const m = re.exec(html);
        i = m ? m.index : n;
      }
    }
  }

  // 替每個真的 <script> 開始標籤補上 CSP nonce（緊接在標籤名之後；屬性重複時以第一個為準，所以作者原有的 nonce 不影響）
  function addScriptNonce(html, nonce) {
    if (!nonce) return html;
    const at = [];
    scanHtmlTags(html, (t) => { if (!t.end && t.name === 'script') at.push(t.nameEnd); });
    const attr = ` nonce="${escapeAttr(nonce)}"`;
    let out = '';
    let last = 0;
    for (const p of at) {
      out += html.slice(last, p) + attr;
      last = p;
    }
    return out + html.slice(last);
  }

  // 插在最後一個真的 </body> 結束標籤之前（沒有就接在文件尾）；用切片組字串，snippet 裡的 $& / $' 等不會被當成取代樣式
  function injectBeforeBodyEnd(html, snippet) {
    let at = -1;
    scanHtmlTags(html, (t) => { if (t.end && t.name === 'body') at = t.start; });
    return at < 0 ? html + snippet : html.slice(0, at) + snippet + html.slice(at);
  }

  // 預覽文件尾端要注入的腳本：連結修正 + 圖片按需載入。
  // 作者自己指定了 <base href> 時，相對網址由他的 base 決定（inlineRelativeAssets 也同樣尊重），不注入圖片腳本。
  function previewScripts(html, info, nonce, nav = 0, hash = '') {
    return linkFixScript(info, nonce, nav, hash) + (/<base\b[^>]*\bhref\s*=/i.test(html) ? '' : lazyImageScript(nonce, nav));
  }

  // 組出最終放入 sandbox 的完整預覽文件：HTML 檔補上 CSP nonce、注入連結修正與圖片按需載入腳本。
  // nav / hash：就地換頁時的頁次與錨點（第一頁 nav=0、無錨點）。
  function finalizeDoc(html, info, nonce, nav = 0, hash = '') {
    // xlsx / docx / pptx 的唯讀文件已備妥帶 nonce 的 bootstrap（或自帶渲染器），也沒有需要修正的連結 / 圖片
    if (info.kind === 'xlsx' || info.kind === 'docx' || info.kind === 'pptx') return html;
    // Markdown 預覽文件的 <script> 在 buildDocument 時已帶 nonce；HTML 檔則在這裡統一補上（只改真的 <script> 標籤）
    const doc = info.kind === 'md' ? html : addScriptNonce(html, nonce);
    return injectBeforeBodyEnd(doc, previewScripts(doc, info, nonce, nav, hash));
  }

  // ---------- 就地換頁（像逛網站一樣） ----------
  // 預覽文件之間的連結不再開新分頁：父頁面組好目標文件後，讓預覽 iframe 在「blob: URL」之間導覽。
  //   - blob 文件沿用建立者（Azure DevOps 頁面）的 CSP，既有的 nonce 機制照常運作
  //     （實測 dev.azure.com 的 frame-src / child-src 有開放 blob:；chrome-extension:// 反而會被 CSP 擋下）。
  //   - 每次導覽都是一筆真的歷史紀錄，瀏覽器上一頁 / 前進會逐頁回到之前的文件
  //     （實測：反覆重設 srcdoc 不會留下可用的歷史，上一頁只會重讀目前的 srcdoc 內容）。
  //   - blob URL 建立後不能 revoke：上一頁就是靠瀏覽器重新載入它。
  // 全螢幕模式由 preview.js 用 sandbox.html?nav=N 做同一件事（擴充功能頁面的 CSP 不允許 blob 文件跑 inline script）。
  let navInfos = []; // 第 k 份文件的 info（相對路徑資源以它為基準）；換頁時依 from 截斷
  let navUrls = [];  // 第 k 份文件的 blob URL
  // 就地換頁的世代編號：同一個 iframe 的 contentWindow 換頁後仍是同一個物件，只比對 ev.source 擋不住
  // 「先點 A（很慢）、再點 B（很快）」——A 晚完成時會蓋掉 B。每次請求取號，完成時不是最新的就放棄；
  // 按「← 上一頁」或清掉內嵌預覽時也取號，取消還在組檔中的換頁。
  let navGen = 0;

  // charset 要明講：Blob 一律以 UTF-8 編碼字串，但 text/html 沒帶 charset 時，瀏覽器會依 <meta> 或語系預設值解碼，
  // 沒有 <meta charset> 的 HTML 檔中文會變亂碼（中文錨點也會跟著對不上）。Content-Type 的 charset 優先於 <meta>。
  function docBlobUrl(doc) {
    return URL.createObjectURL(new Blob([doc], { type: 'text/html;charset=utf-8' }));
  }

  // 換頁失敗時的錯誤文件（像瀏覽器的錯誤頁，上一頁仍可回去）。
  // nonce 必須是頁面真正的 nonce：blob 文件繼承 dev.azure.com 的 CSP，沒帶 nonce 的「← 上一頁」腳本會被擋下。
  function errorDocument(info, nonce, nav, message) {
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const html = '<!DOCTYPE html><html><body style="font:14px/1.8 system-ui,sans-serif;color:#444;padding:24px">' +
      `<h3 style="margin:0 0 8px;font-size:16px">無法載入 ${esc(info.path)}</h3><p style="margin:0">${esc(message)}</p></body></html>`;
    return injectBeforeBodyEnd(html, linkFixScript(info, nonce, nav, ''));
  }

  // 確保目前在 Preview 頁籤，並回傳 ADO 自己的預覽區塊：
  //   HTML → ADO 的 srcdoc iframe；Markdown → ADO 自己渲染的 .markdown-preview-container。
  //   PDF 不走這裡（ADO 的 PDF 檔案頁沒有 Preview 頁籤，預覽掛自製的 Preview 頁籤，見 renderDocInline）。
  // 不含我們自己建立的 iframe（呼叫前會先 clearInlinePreview）。
  async function ensurePreviewTarget(kind) {
    // Markdown：優先找 .markdown-preview-container，找不到才退回較外層的 .files-hub-content-preview
    //（selector list 會回傳文件順序最前的元素，兩者巢狀時會抓到外層，所以要分開查）
    const find = kind === 'md'
      ? () => document.querySelector('.markdown-preview-container') || document.querySelector('.files-hub-content-preview')
      : () => document.querySelector(`iframe[srcdoc]:not([${FRAME_ATTR}])`);
    let frame = find();
    if (frame) return frame;
    // 頁籤文字會隨 ADO 顯示語言改變，先用與 _a=preview 對應的 id 找，文字比對只當備援
    const tab = document.querySelector('.bolt-tabbar #__bolt-tab-preview')
      || [...document.querySelectorAll('.bolt-tabbar [role="tab"]')]
        .find((t) => /^preview$/i.test(t.textContent.trim()));
    if (!tab) throw new Error(message('previewTabMissing'));
    tab.click();
    for (let i = 0; i < 40 && !(frame = find()); i++) await sleep(100);
    if (!frame) throw new Error(message('previewContentPending'));
    return frame;
  }

  // ---------- PDF / Excel 的內嵌預覽：自製「Preview」頁籤 ----------
  // ADO 的 PDF / xlsx 檔案頁沒有 Preview 頁籤（實測只有 Contents / History / Compare / Blame）。
  // 預覽若寄生在 Contents 下、把 .page-content 整塊隱藏，其他頁籤會切不動（它們的內容都在被隱藏的區塊裡）；
  // 所以在 .bolt-tabbar-tabs 補一個我們自己的「Preview」頁籤：預覽只在這個頁籤顯示，
  // 切到 ADO 原生頁籤就顯示各自的內容（.page-content 節點由 React 保留、內容依頁籤替換——實測確認）。
  const DOC_TAB_ATTR = 'data-ado-doc-tab';

  function ensureDocPreviewTab() {
    const bar = document.querySelector('.bolt-tabbar .bolt-tabbar-tabs') || document.querySelector('.bolt-tabbar');
    if (!bar) return null;
    let tab = document.querySelector(`.bolt-tabbar [${DOC_TAB_ATTR}]`);
    if (tab) return tab;
    const base = bar.querySelector('.bolt-tab');
    if (!base) return null;
    // 複製 ADO 的頁籤節點本身（保留 bolt-tab 的選取樣式），內容與識別屬性重新給
    tab = base.cloneNode(false);
    tab.id = '__ado-pdf-preview-tab';
    tab.setAttribute(DOC_TAB_ATTR, '1');
    tab.removeAttribute('accesskey');
    tab.removeAttribute('data-focuszone');
    tab.removeAttribute('aria-posinset');
    tab.removeAttribute('aria-setsize');
    tab.innerHTML = '<span class="bolt-tab-inner-container"><span class="bolt-tab-text" data-content="Preview">Preview</span></span>';
    tab.addEventListener('click', () => {
      if (!active?.docTab) return;
      active.docTabActive = true;
      syncDocView();
      fitFrame();
    });
    bar.appendChild(tab);
    return tab;
  }

  // 顯示狀態跟著 docTabActive：Preview 頁籤＝顯示預覽 iframe，其他頁籤＝顯示 ADO 原生內容
  function syncDocView() {
    if (!active?.docTab) return;
    const show = !!active.docTabActive;
    if (active.old?.isConnected) active.old.style.display = show ? 'none' : active.oldDisplay;
    active.frame.style.display = show ? 'block' : 'none';
    active.docTab.classList.toggle('selected', show);
    active.docTab.setAttribute('aria-selected', show ? 'true' : 'false');
    active.docTab.tabIndex = show ? 0 : -1;
    if (show) {
      for (const t of document.querySelectorAll('.bolt-tabbar .bolt-tab')) {
        if (t !== active.docTab) {
          t.classList.remove('selected');
          t.setAttribute('aria-selected', 'false');
        }
      }
    }
  }

  // 點 ADO 原生頁籤時收起預覽、顯示該頁籤的內容（React 自己會替換 .page-content 的內容與選取狀態）
  document.addEventListener('click', (e) => {
    const tab = e.target instanceof Element ? e.target.closest('.bolt-tabbar [role="tab"]') : null;
    if (!tab || !active?.docTab || tab === active.docTab) return;
    active.docTabActive = false;
    syncDocView();
    // React 狀態沒變（點到它已選中的頁籤）時不會重畫選取樣式，這裡補上
    tab.classList.add('selected');
    tab.setAttribute('aria-selected', 'true');
  });

  // PDF 檔案頁的檔案內容區：.bolt-tabbar 的兄弟節點 .page-content；找不到就稍等 SPA 渲染
  async function waitForDocPane() {
    for (let i = 0; i < 40; i++) {
      const pane = document.querySelector('.bolt-tabbar ~ .page-content');
      if (pane) return pane;
      await sleep(100);
    }
    throw new Error(message('previewFileContentMissing'));
  }

  // 內嵌預覽（PDF / xlsx / docx / pptx 共用）：PDF 交給 Chrome 內建檢視器，xlsx / docx / pptx 交給各自的唯讀預覽文件
  async function renderDocInline(info) {
    const isPdf = info.kind === 'pdf';
    const gen = ++renderGen;
    clearInlinePreview();
    const [built, pane] = await Promise.all([
      isPdf ? fetchBinary(info) : buildDocument(info, getNonce()),
      waitForDocPane(),
    ]);
    // 等待期間有更新的一次 render、或使用者已切到別的檔案 / 分支：這次的結果作廢
    const now = parseLocation();
    if (gen !== renderGen || !now || previewKey(now) !== previewKey(info)) return;
    clearInlinePreview(); // 這次是最新的；若仍有舊預覽（例如同一檔案重按），先清掉

    const tab = ensureDocPreviewTab();
    if (!tab) throw new Error(message('previewTabBarMissing'));

    const f = document.createElement('iframe');
    f.setAttribute(FRAME_ATTR, '1');
    f.style.cssText = 'width:100%;height:80vh;border:0;background:#fff;display:block';
    navInfos = [info];
    if (isPdf) {
      // PDF 由 Chrome 內建檢視器算繪，刻意不加 sandbox：實測 sandbox（無 allow-same-origin）會讓
      // 內建檢視器載不起來（見「PDF」段落）；PDF 不是可執行的文件，沒有網頁腳本的疑慮
      navUrls = [pdfBlobUrl(built)];
    } else {
      // xlsx 產出的是 HTML 唯讀文件（bootstrap 需要執行），與 Markdown 一樣走 sandbox iframe
      f.setAttribute('sandbox', 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals');
      f.setAttribute('allow', 'fullscreen');
      f.setAttribute('allowfullscreen', '');
      navUrls = [docBlobUrl(built)];
    }
    f.src = navUrls[0];
    pane.insertAdjacentElement('afterend', f);
    active = { key: previewKey(info), frame: f, old: pane, oldDisplay: pane.style.display, info, docTab: tab, docTabActive: true };
    syncDocView();
    fitFrame();
  }

  // ---------- Markdown ----------
  // Azure DevOps 目前的主題：body 有 ms-vss-web-vsts-theme-dark 即深色；預覽文件以此決定初始深淺色。
  function adoTheme() {
    const cls = document.body.className;
    if (/ms-vss-web-vsts-theme-dark/.test(cls)) return 'dark';
    if (/ms-vss-web-vsts-theme/.test(cls)) return 'light';
    return 'auto';
  }

  // 把 Markdown 原始碼轉成完整的預覽 HTML 文件（含主題、目錄、bootstrap 腳本），
  // 並把相對路徑的圖片透過 Git Items API 抓回來內嵌。
  // Markdown 原始碼 → 完整預覽文件（主題、目錄、bootstrap）；repo 檔與工作項目附件共用
  function markdownShell(md, fileName, nonce) {
    const r = AdoMarkdown.render(md);
    return AdoMarkdownShell.buildDocument({
      html: r.html, toc: r.toc, title: r.title, fileName,
      theme: adoTheme(), nonce, mermaidSrc: r.hasMermaid ? MERMAID_URL : '', mermaidFallback: true,
    });
  }

  async function buildMarkdownDocument(md, info, nonce, assetOpts) {
    const fileName = info.path.split('/').pop(); // path 來自 URLSearchParams，已經是解碼後的值
    return inlineRelativeAssets(markdownShell(md, fileName, nonce), info, assetOpts);
  }

  // mermaid 的備援載入：sandbox iframe（origin 為 null）直接 <script src="chrome-extension://…"> 可能被擋，
  // 失敗時預覽文件會向父頁面要原始碼，由 content script 用擴充功能的身分抓回來再 postMessage 回去。
  // 服務對象：repo 檔的內嵌預覽 iframe 與工作項目附件的預覽 iframe。
  window.addEventListener('message', (ev) => {
    if (ev.data?.type !== 'ado-md-mermaid-request' || !ev.source) return;
    const frame = [...document.querySelectorAll(`iframe[${FRAME_ATTR}], iframe[${ATT_FRAME_ATTR}]`)]
      .find((f) => f.contentWindow === ev.source);
    if (!frame) return;
    fetch(MERMAID_URL).then((r) => r.text()).then(
      (source) => ev.source.postMessage({ type: 'ado-md-mermaid-source', source }, '*'),
      (e) => ev.source.postMessage({ type: 'ado-md-mermaid-source', error: String(e?.message || e) }, '*'),
    );
  });

  // 依檔案類型產生要放進 sandbox 的完整 HTML（尚未補 nonce / 連結修正腳本）
  // assetOpts：傳給 inlineRelativeAssets（全螢幕模式帶 totalBytes）
  async function buildDocument(info, nonce, assetOpts) {
    // xlsx 是二進位檔：經 AdoXlsx 產出唯讀表格文件（沒有相對路徑資源要內嵌）
    if (info.kind === 'xlsx') return buildXlsxDocument(info, nonce);
    // docx 是二進位檔：經 AdoDocx 產出高保真預覽文件（自帶渲染器）
    if (info.kind === 'docx') return buildDocxDocument(info, nonce);
    // pptx 是二進位檔：經 AdoPptx 產出高保真預覽文件（自帶渲染器）
    if (info.kind === 'pptx') return buildPptxDocument(info, nonce);
    const source = await fetchSource(info);
    // 資源上限要先扣掉主檔本身的大小，總量才會真的落在配額內
    if (assetOpts && assetOpts.totalBytes != null) {
      assetOpts = { ...assetOpts, totalBytes: Math.max(0, assetOpts.totalBytes - byteSize(source)) };
    }
    return info.kind === 'md'
      ? buildMarkdownDocument(source, info, nonce, assetOpts)
      : inlineRelativeAssets(source, info, assetOpts);
  }

  // ---------- 1. 內嵌 ----------
  // ADO 的預覽區塊是 React 管理的節點，不能用 replaceWith 拿掉：切換檔案時 React 要更新那個
  // 已不在 DOM 裡的節點，整個區塊會變成「An unexpected error has occurred within this region of the page」。
  // 做法：把原節點隱藏、把我們的 iframe 插在它後面；換檔案或 ADO 重建預覽區塊時再把 iframe 移除、恢復原節點。
  let active = null; // { key, frame, old, oldDisplay, info, docTab?, docTabActive? }

  // key 用 info.version（網址的 version= 或版本選擇器上推斷的分支），切換分支時即使網址沒變也會重建
  const previewKey = (info) => `${info.path}|${info.version}`;

  function clearInlinePreview() {
    if (!active) return;
    navGen++;
    active.frame.remove();
    if (active.docTab) active.docTab.remove(); // PDF 的自製 Preview 頁籤一起收掉
    if (active.old.isConnected) active.old.style.display = active.oldDisplay;
    active = null;
    navInfos = [];
    navUrls = [];
  }

  // 由 MutationObserver 持續呼叫：網址換了檔案 / 分支，或 ADO 把原節點或我們的 iframe 拿掉，就清掉內嵌預覽
  function reconcileInlinePreview() {
    if (!active) return;
    const info = parseLocation();
    if (!info || !active.frame.isConnected) { clearInlinePreview(); return; }
    if (active.docTab) {
      // PDF：React 只替換 .page-content 的內容（節點保留，實測確認）；若 ADO 重建了頁籤列或內容區，
      // 把 Preview 頁籤補回去、換抓新的 pane，顯示狀態跟著 docTabActive（切頁籤時預覽不該被收掉）
      if (!active.old.isConnected) {
        const pane = document.querySelector('.bolt-tabbar ~ .page-content');
        if (pane) { active.old = pane; active.oldDisplay = pane.style.display; }
      }
      active.docTab = ensureDocPreviewTab();
      syncDocView();
    } else if (!active.old.isConnected) { clearInlinePreview(); return; }
    // 版本選擇器在 SPA 重繪時可能暫時不存在（info.version 為空），這時無法判斷分支，不要誤清
    if (!info.version && !new URLSearchParams(location.search).get('version')) return;
    if (previewKey(info) !== active.key) clearInlinePreview();
  }

  // 每次 renderInline 的世代編號：抓檔期間若使用者切到別的檔案並開了新的預覽，舊的那次完成後要直接放棄，
  // 不能清掉新預覽、把舊內容塞進已失效的節點
  let renderGen = 0;

  async function renderInline() {
    const info = parseLocation();
    if (!info) return;
    // PDF / xlsx / docx / pptx 不共用這條路徑：ADO 的這些檔案頁沒有 Preview 頁籤，預覽掛自製的 Preview 頁籤（見 renderDocInline）
    if (info.kind === 'pdf' || info.kind === 'xlsx' || info.kind === 'docx' || info.kind === 'pptx') return renderDocInline(info);
    const gen = ++renderGen;
    clearInlinePreview();
    // srcdoc 會繼承 dev.azure.com 的 CSP（script-src 'nonce-…' 'strict-dynamic'），
    // 所以每個 <script> 都要帶上同一個 nonce 才會被允許執行。
    const nonce = getNonce();
    const [html, old] = await Promise.all([buildDocument(info, nonce), ensurePreviewTarget(info.kind)]);
    // 等待期間有更新的一次 renderInline、或使用者已切到別的檔案 / 分支：這次的結果作廢
    const now = parseLocation();
    if (gen !== renderGen || !now || previewKey(now) !== previewKey(info) || !old.isConnected) return;
    clearInlinePreview(); // 這次是最新的；若仍有舊預覽（例如同一檔案重按），先清掉

    const doc = finalizeDoc(html, info, nonce, 0, '');

    const f = document.createElement('iframe');
    f.className = info.kind === 'md' ? '' : old.className;
    f.setAttribute(FRAME_ATTR, '1');
    const bg = info.kind === 'md' && adoTheme() === 'dark' ? '#1b1b1f' : '#fff';
    f.style.cssText = `width:100%;height:80vh;border:0;background:${bg};display:block`;
    // 刻意不加 allow-same-origin：頁面腳本無法存取 Azure DevOps 的 cookie / session
    f.setAttribute('sandbox', 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals');
    // 讓 Markdown 預覽的 mermaid 全螢幕檢視能用 Fullscreen API（不給也能運作，只會蓋滿預覽區）
    f.setAttribute('allow', 'fullscreen');
    f.setAttribute('allowfullscreen', '');
    // 用 blob: URL 導覽而不是 srcdoc：每份文件都是真的歷史紀錄，瀏覽器上一頁 / 前進可用（見「就地換頁」段落）
    navInfos = [info];
    navUrls = [docBlobUrl(doc)];
    f.src = navUrls[0];
    const oldDisplay = old.style.display;
    old.insertAdjacentElement('afterend', f);
    old.style.display = 'none';
    active = { key: previewKey(info), frame: f, old, oldDisplay, info };
    fitFrame();
  }

  // 執行期圖片的回應端（內嵌模式）：只服務目前的內嵌 iframe，用它建立時的 info（之後即使換了檔案也不受影響）
  window.addEventListener('message', (ev) => {
    if (ev.data?.type !== 'ado-asset-request' || typeof ev.data.ref !== 'string' || !ev.source) return;
    if (!active || ev.source !== active.frame.contentWindow) return;
    // from：這份文件在換頁歷史中的頁次；換頁後相對路徑要以「那份文件」所在的目錄為基準
    replyAsset(ev.source, ev.data.ref, navInfos[ev.data.from] || active.info);
  });

  // 就地換頁的請求端（內嵌模式）：預覽文件點到另一份支援格式的文件
  window.addEventListener('message', async (ev) => {
    const d = ev.data;
    if (d?.type !== 'ado-nav-request' || typeof d.path !== 'string' || !ev.source) return;
    if (!active || ev.source !== active.frame.contentWindow) return;
    const gen = ++navGen;
    const from = typeof d.from === 'number' ? d.from : navInfos.length - 1;
    const base = navInfos[from] || active.info;
    const info = { ...base, path: d.path, kind: kindOf(d.path) };
    const nav = from + 1;
    const nonce = getNonce();
    let doc;
    try {
      doc = finalizeDoc(await buildDocument(info, nonce), info, nonce, nav, d.hash || '');
    } catch (e) {
      doc = errorDocument(info, nonce, nav, String(e?.message || e));
    }
    // 抓檔期間使用者可能又換了檔案或又點了連結：只認最新一次請求、且同一個還在的 iframe
    if (gen !== navGen || !active || ev.source !== active.frame.contentWindow) return;
    navInfos = navInfos.slice(0, from + 1); navInfos.push(info);
    navUrls = navUrls.slice(0, from + 1); navUrls.push(docBlobUrl(doc));
    active.frame.src = navUrls[nav];
    active.info = info;
    fitFrame();
  });

  // ← 上一頁（預覽文件內的按鈕）：呼叫瀏覽器上一頁，與工具列的上一頁走同一條歷史，不會多堆一筆
  window.addEventListener('message', (ev) => {
    if (ev.data?.type !== 'ado-nav-back' || !ev.source) return;
    if (!active || ev.source !== active.frame.contentWindow) return;
    navGen++; // 取消還在組檔中的換頁
    history.back();
  });

  // 讓內嵌 iframe 填滿頁籤列以下的視窗高度，網頁在 iframe 內自行捲動
  // （不用內容高度撐開：vh 單位的版面會跟著 iframe 一起長，形成無限迴圈）
  function fitFrame() {
    const f = document.querySelector(`iframe[${FRAME_ATTR}]`);
    if (!f) return;
    const top = f.getBoundingClientRect().top;
    f.style.height = `${Math.max(400, Math.floor(window.innerHeight - top - 16))}px`;
  }
  window.addEventListener('resize', fitFrame);

  // ---------- 自動預覽 ----------
  // 開啟支援的檔案時自動顯示內嵌預覽，不必按按鈕。
  // 每個檔案 key 只自動觸發一次，切換檔案 / 分支（key 改變）才會再自動顯示：
  //   - renderInline 會改動 DOM、觸發本檔底部的 MutationObserver，不去重會形成「自動預覽 → DOM 變動 → 又自動預覽」的迴圈
  //   - 使用者手動切回 Contents 等頁籤後不該被強行拉回 Preview；ADO 重建預覽區塊時同理，需要時按按鈕即可
  let autoKey = null;        // 最後一次自動顯示（含嘗試失敗、進行中）的檔案 key
  // 不另設「自動顯示進行中」鎖：renderInline 改 DOM 引發的 MutationObserver 重入一律是同一個 key，已由 autoKey 擋下；
  // 換了檔案（key 不同）就要立刻為新檔案自動顯示——舊的那次由 renderGen 作廢，不會蓋掉新預覽。
  // （舊做法在前一次還在下載時直接 return，切到另一個檔案後若 DOM 已穩定、不再變動，新檔案就永遠不會自動預覽。）

  // 使用者明確停留在其他頁籤（History / Blame / Commit…）時不要搶走焦點；
  // 沒有 _a、_a=contents 或 _a=preview 則視為「打開檔案」，自動顯示預覽。
  function inOtherTab() {
    const a = new URLSearchParams(location.search).get('_a') || '';
    if (!a || /^(contents|preview)$/i.test(a)) return false;
    // 未知的 _a 值仍照樣自動預覽：ADO 改頁籤參數時寧可多預覽一次，也不要功能整個失效
    return /^(history|blame|commit|branch|tag|diff|compare|push|pull|shelveset|setting)/i.test(a);
  }

  function maybeAutoPreview(info) {
    if (inOtherTab()) return;
    // 版本選擇器還沒渲染時 version 為空，抓檔會落到 API 的預設分支（檔案不在預設分支時回 404）；
    // 等分支確定後的 MutationObserver 呼叫再自動顯示。網址帶 version= 時一開始就緒。
    if (!info.version) return;
    const key = previewKey(info);
    if (key === autoKey || (active && active.key === key)) { autoKey = key; return; }
    autoKey = key;
    renderInline()
      .catch((e) => console.warn('[Azure DevOps HTML Preview] 自動預覽失敗：', e));
  }

  // ---------- 2. 全螢幕（新視窗） ----------
  async function openWindow() {
    const info = parseLocation();
    if (!info) return;
    // PDF 不走 background 的 sandbox 頁：PDF 不是 HTML 文件，而且整份 PDF 要放進 chrome.storage.session
    // 會撞上 10 MB 配額。改開一個 popup 視窗直接導去 PDF 的 blob: URL（見 openPdfWindow）。
    if (info.kind === 'pdf') return openPdfWindow(info);
    // 全螢幕模式跑在擴充功能的 sandbox 頁（非 srcdoc），#錨點本來就正常；
    // 仍注入連結修正腳本，讓相對路徑連結能開到對應的 Azure DevOps 檔案。sandbox CSP 允許 inline script，nonce 給空字串即可。
    const built = await buildDocument(info, '', { totalBytes: ASSET_TOTAL_BYTES });
    const html = finalizeDoc(built, info, '', 0, '');
    const title = `${info.path.split('/').pop()} – ${LABELS[info.kind].windowSuffix}`;
    // chrome.storage.session 的配額算的是 JSON 序列化後的大小（含跳脫字元、key 與標題），
    // 所以用與 background 寫入時相同的物件來量，而不是只量 HTML 字串
    const size = byteSize(JSON.stringify({ html, title, info }));
    if (size > PAYLOAD_MAX_BYTES) {
      throw new Error(message('previewTooLarge', (size / 1024 / 1024).toFixed(1)));
    }
    const reply = await chrome.runtime.sendMessage({ type: 'open-preview', html, title, info });
    if (!reply?.ok) throw new Error(reply?.error || message('previewWindowUnavailable'));
  }

  // PDF 的全螢幕：popup 視窗直接交給 Chrome 內建的 PDF 檢視器，與內嵌模式共用同一套抓檔邏輯（見「PDF」段落）
  async function openPdfWindow(info) {
    // window.open 必須在使用者手勢的同步階段呼叫，否則會被快顯攔截器擋掉：先開空白視窗，抓完檔再導去 PDF。
    // 明確給 left / top / width / height（沿用來源視窗的位置與大小）：macOS 上依賴預設尺寸的 popup 可能變成 1×33px。
    const w = window.open('', '_blank',
      `popup=1,left=${window.screenX},top=${window.screenY},width=${window.outerWidth},height=${window.outerHeight}`);
    if (!w) throw new Error(message('previewPopupBlocked'));
    w.opener = null; // PDF 檢視器不需要回連這個分頁
    try {
      // blob URL 由這個 ADO 分頁建立（建立者存活，popup 才載得動）；導覽後顯示的就是 PDF 檢視器
      w.location.href = pdfBlobUrl(await fetchBinary(info));
      w.focus();
    } catch (e) {
      w.close(); // 抓檔失敗就不要留下一個空白視窗
      throw e;
    }
  }

  // 執行期圖片的回應端（全螢幕模式）：新視窗的 preview.js 沒有 Azure DevOps 的 cookie，
  // 經 background 轉到這裡，由原本的 ADO 分頁代為抓圖；info 是開啟視窗當下的檔案資訊
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === 'fetch-asset' && typeof msg.ref === 'string' && msg.info) {
      fetchImageDataUrl(msg.info, msg.ref).then(
        (value) => sendResponse({ ok: true, value }),
        (e) => sendResponse({ ok: false, error: String(e?.message || e) }),
      );
      return true; // 非同步回覆
    }
    // 全螢幕視窗裡就地換頁：preview.js 沒有 Azure DevOps 的 cookie，轉來這裡組好整份預覽文件再回傳
    if (msg?.type === 'build-preview-doc' && msg.info) {
      (async () => {
        try {
          const info = { ...msg.info, kind: kindOf(msg.info.path) };
          const html = finalizeDoc(await buildDocument(info, '', { totalBytes: ASSET_TOTAL_BYTES }), info, '', msg.nav || 0, msg.hash || '');
          sendResponse({ ok: true, html });
        } catch (e) {
          sendResponse({ ok: false, error: String(e?.message || e) });
        }
      })();
      return true; // 非同步回覆
    }
  });

  // ---------- 工作項目附件（Boards → Work item → Attachments） ----------
  // 點工作項目的附件會開 ADO 的附件預覽對話框（.attachment-preview-modal-content），.html / .md 只顯示原始碼。
  // 偵測到對話框顯示 HTML / Markdown 附件時，改以 sandbox iframe 顯示渲染後的網頁 / Markdown 預覽，
  // 標題列另加「原始碼 / 預覽」切換鈕，隨時可回到 ADO 原本的原始碼檢視。
  //   - 附件網址：對話框只有檔名、沒有附件 id。以工作項目 REST API（$expand=relations）取 AttachedFile 關聯、
  //     依 attributes.name 比對檔名（寬鬆比對，見 looseText）；同名附件不只一份、或檔名比對不到時，
  //     抓回內容與 ADO 已顯示的原始碼比對，挑出正確的那份。
  //   - 工作項目 id：網址 /_workitems/edit/{id}，或看板 / Backlog / 查詢開的對話框（?workitem={id}）。
  //   - 附件不在 repo 裡、沒有目錄：相對路徑的資源與連結無從解析，不內嵌資源、不就地換頁；
  //     預覽文件只注入 attachmentLinkScript（#錨點、外部連結開新分頁、Esc 關閉對話框）。
  //   - 安全規則與 repo 檔的內嵌預覽相同：sandbox 不含 allow-same-origin、blob: 文件繼承 ADO 的 CSP，每個 <script> 補 nonce。
  //   - 對話框內容由 React 管理：不移除 ADO 的節點，只隱藏它、把 iframe 插在旁邊；
  //     左右切換附件（< >）時 React 會換掉標題與內容，由 reconcileAttachmentPreview 偵測後重建。
  //   - 與 repo 檔的內嵌預覽（active）完全分開管理：reconcileInlinePreview 在非 repo 頁面會清掉 active。
  const attKindOf = (name) => (/\.html?$/i.test(name) ? 'html' : /\.(md|markdown)$/i.test(name) ? 'md' : null);
  const ATT_HIDDEN_ATTR = 'data-ado-att-hidden'; // 我們隱藏的 ADO 節點（恢復時只動這些）
  let att = null;                  // { key, kind, content, contentStyle, frame, toggle }
  let attRelations = null;         // { id, promise }：對話框開啟期間快取工作項目的附件清單
  const attDocs = new Map();       // key → 預覽文件的 blob URL（React 重建內容節點時直接重掛，不重抓）
  const attPending = new Set();    // 組檔中的 key（MutationObserver 重入時不重複抓檔）
  const attFailed = new Set();     // 失敗過的 key：保留 ADO 的原始碼檢視，不在每次 DOM 變動時重試
  const attSourceKeys = new Set(); // 使用者切到「原始碼」的 key

  function workItemId() {
    const q = new URLSearchParams(location.search).get('workitem');
    if (q && /^\d+$/.test(q)) return q;
    const m = location.pathname.match(/\/_workitems\/edit\/(\d+)/);
    return m ? m[1] : null;
  }

  function attachmentModalParts() {
    const modal = document.querySelector('.attachment-preview-modal-content');
    if (!modal) return null;
    const header = modal.querySelector('.attachment-preview-header');
    return {
      name: header?.firstElementChild?.textContent.trim() || '',
      content: modal.querySelector('.attachment-preview-content'),
      actions: header?.childElementCount > 1 ? header.lastElementChild : null, // 右側按鈕列（Edit comment / Download / Delete / ×）
      close: header?.querySelector('.ms-Icon--Clear')?.closest('button') || null,
    };
  }

  // 工作項目的附件清單（org 層級的 API 不需要專案名，看板 / 查詢對話框也適用）。
  // 取回後也同步存進 entry.list，reconcileAttachmentPreview 才能同步判斷檔名是否重複（見 attachmentKey）
  function attachmentRelations(id) {
    if (attRelations?.id !== id) {
      const org = location.pathname.split('/')[1];
      const entry = { id, promise: null, list: null };
      entry.promise = fetch(`${location.origin}/${org}/_apis/wit/workitems/${id}?$expand=relations&api-version=7.1`, { credentials: 'include' })
        .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
        .then((wi) => { entry.list = (wi.relations || []).filter((x) => x.rel === 'AttachedFile'); return entry.list; });
      attRelations = entry;
      entry.promise.catch(() => { if (attRelations === entry) attRelations = null; });
    }
    return attRelations.promise;
  }

  async function fetchAttachmentText(url, name) {
    const res = await fetch(`${url}?fileName=${encodeURIComponent(name)}&api-version=7.1`, { credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  }

  // 對話框上的檔名與原始碼只能「寬鬆」比對：在中英文之間自動加空格的擴充功能（盤古之白類）會直接改寫 ADO 的 DOM 文字，
  // 實測對話框標題 `2026-11-30-官網.html` 被改成 `2026-11-30 - 官網.html`，完全相等的比對就找不到附件。
  // 兩端都去掉所有空白；另做 NFKC，容忍這類工具可能做的全形／半形標點轉換，也順帶吸收 CRLF / LF 的差異。
  const looseText = (s) => String(s).normalize('NFKC').replace(/\s+/g, '');
  const relationName = (x) => x.attributes?.name || '';

  // shown：ADO 對話框顯示的原始碼（looseText 後；檔名不唯一時才有）。取的是算 key 當下的值（見 attachmentKey），
  // 組好的文件才會與 key 的指紋一致——抓檔期間使用者切到另一份同名附件也不會張冠李戴
  async function attachmentSource(id, name, shown) {
    const all = await attachmentRelations(id);
    const want = looseText(name);
    let rels = all.filter((x) => looseText(relationName(x)) === want);
    const byName = rels.length > 0;
    if (rels.length === 1) return fetchAttachmentText(rels[0].url, relationName(rels[0]));
    // 檔名比對不到：改在同類型（HTML / Markdown）的附件裡比對內容
    if (!byName) rels = all.filter((x) => attKindOf(relationName(x)) === attKindOf(name));
    if (!rels.length || (!byName && shown == null)) throw new Error('找不到附件（可能尚未儲存工作項目）');
    // 抓檔時帶 API 上的真實檔名（不是對話框上可能被改寫的那個）
    const texts = await Promise.all(rels.map((x) => fetchAttachmentText(x.url, relationName(x))));
    const hit = shown != null ? texts.find((t) => looseText(t) === shown) : undefined;
    if (hit != null) return hit;
    if (byName) return texts[0];
    throw new Error('找不到附件（可能尚未儲存工作項目）');
  }

  // 原始碼的簡短指紋（長度＋FNV-1a 32-bit），只用來區分同名附件的 key
  function textFingerprint(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return `${s.length}:${(h >>> 0).toString(36)}`;
  }

  // 對話框目前顯示的附件的 key（att、attDocs 快取與各狀態集合都以它為準）。檔名與原始碼都先過 looseText，
  // 其他擴充功能事後改寫 DOM 文字（加空格）時 key 才不會跟著變、反覆重建預覽：
  //   - 檔名在工作項目內唯一：`${id}|${name}`
  //   - 同名附件不只一份，或檔名比對不到（改以內容比對）：再加上 ADO 顯示的原始碼指紋。左右切換同名附件時 key 才會不同，
  //     不會沿用上一份的預覽或 attDocs 快取；shown 是當下的原始碼，組檔時用它挑出對的那份
  // 附件清單還沒取回（無法判斷是否重名），或需要原始碼但尚未顯示時回傳 null，等清單取回 / 下一次 DOM 變動再判斷。
  function attachmentKey(id, p) {
    const list = attRelations?.id === id ? attRelations.list : null;
    if (!list) return null;
    const name = looseText(p.name);
    const base = `${id}|${name}`;
    if (list.filter((x) => looseText(relationName(x)) === name).length === 1) return { key: base, shown: null };
    const pre = p.content.querySelector('pre');
    const shown = pre ? looseText(pre.textContent) : '';
    if (!shown) return null; // 原始碼還沒渲染出來：以空內容算出的 key 一定比對失敗，會誤記一筆「附件預覽失敗」
    return { key: `${base}|${textFingerprint(shown)}`, shown };
  }

  // 附件預覽文件裡的連結：附件沒有目錄，相對路徑無從解析（點了不動作）；
  // #錨點交給 jumpTo（blob: 文件的 fragment 導覽會被擋，改成自己捲動）、絕對網址開新分頁；iframe 有焦點時 Esc 送不到 ADO，轉給父頁面關閉對話框
  function attachmentLinkScript(nonce) {
    return `<script nonce="${escapeAttr(nonce)}">(function(){
// blob: 預覽文件跑在 sandbox（opaque origin）裡，Chrome 會靜默擋下它的 fragment 導覽：原生點擊 #x 與
// location.hash=… 都不換網址、不捲動、不觸發 hashchange（全螢幕的 sandbox.html 不是 blob:，不受影響）。
// 所以這類文件改為自己捲到目標，並以 replaceState 更新網址、補發 hashchange，讓依賴 location.hash 的網頁腳本照常運作。
// 判斷條件是「blob: 且 origin 為 null（sandbox）」：未 sandbox 的 blob: 文件原生導覽正常，維持原生行為。
var HASH_BLOCKED=location.protocol==='blob:'&&window.origin==='null';
function findFrag(f){
  var d=f;try{d=decodeURIComponent(f);}catch(_e){}
  var el=document.getElementById(f)||document.getElementById(d);if(el)return el;
  var n=document.getElementsByName(d);for(var i=0;i<n.length;i++)if(n[i].tagName==='A')return n[i];
  return null;
}
function jumpTo(href){
  var f=href.slice(1),oldURL=location.href;
  try{history.replaceState(history.state,'',href);}catch(_e){}
  var el=findFrag(f);
  if(el)el.scrollIntoView();else if(f===''||f.toLowerCase()==='top')window.scrollTo(0,0);
  if(location.href!==oldURL){try{window.dispatchEvent(new HashChangeEvent('hashchange',{oldURL:oldURL,newURL:location.href}));}catch(_e){}}
}
// 錨點在冒泡的最後（window）才處理：網頁把 <a href="#"> 當按鈕、自己 preventDefault 或 stopPropagation 時不介入
if(HASH_BLOCKED)window.addEventListener('click',function(e){
  if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;
  var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(!a)return;
  var href=a.getAttribute('href')||'';if(href.charAt(0)!=='#')return;
  e.preventDefault();jumpTo(href);
});
document.addEventListener('click',function(e){
  if(e.defaultPrevented)return;
  var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(!a)return;
  var href=a.getAttribute('href')||'';
  var modified=e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey;
  if(href.charAt(0)==='#'){if(modified||HASH_BLOCKED)return;e.preventDefault();location.hash=href;return;}
  if(/^(javascript|mailto|tel|data|blob):/i.test(href))return;
  if(/^[a-z][a-z0-9+.-]*:/i.test(href)||href.indexOf('//')===0){
    if(modified){a.setAttribute('target','_blank');a.setAttribute('rel','noopener');return;}
    e.preventDefault();window.open(href,'_blank','noopener');return;
  }
  e.preventDefault();
},true);
document.addEventListener('keydown',function(e){
  if(e.key==='Escape'&&!e.defaultPrevented)window.parent.postMessage({type:'ado-att-escape'},'*');
});
})();<\/script>`;
  }

  function buildAttachmentDocument(kind, name, source, nonce) {
    const doc = kind === 'md' ? markdownShell(source, name, nonce) : addScriptNonce(source, nonce);
    return injectBeforeBodyEnd(doc, attachmentLinkScript(nonce));
  }

  function clearAttachmentPreview() {
    if (!att) return;
    att.frame.remove();
    att.toggle?.remove();
    if (att.content.isConnected) {
      if (att.contentStyle) att.content.setAttribute('style', att.contentStyle); else att.content.removeAttribute('style');
      for (const c of att.content.querySelectorAll(`:scope > [${ATT_HIDDEN_ATTR}]`)) {
        c.style.display = c.getAttribute(ATT_HIDDEN_ATTR);
        c.removeAttribute(ATT_HIDDEN_ATTR);
      }
    }
    att = null;
  }

  // 依模式切換顯示：預覽＝隱藏 ADO 的內容節點、顯示 iframe；原始碼＝反之。
  // 原始碼檢視的尺寸來自 ADO 的 .text-attachment-preview（min/max 寬高），它被隱藏後容器會塌成 300×150，
  // 所以預覽模式讓容器撐滿左右箭頭之間的區域。每次 DOM 變動都會呼叫（React 新加的節點也要隱藏），必須冪等。
  function applyAttachmentMode() {
    const preview = !attSourceKeys.has(att.key);
    for (const c of att.content.children) {
      if (c === att.frame) continue;
      if (preview && !c.hasAttribute(ATT_HIDDEN_ATTR)) {
        c.setAttribute(ATT_HIDDEN_ATTR, c.style.display);
        c.style.display = 'none';
      } else if (!preview && c.hasAttribute(ATT_HIDDEN_ATTR)) {
        c.style.display = c.getAttribute(ATT_HIDDEN_ATTR);
        c.removeAttribute(ATT_HIDDEN_ATTR);
      }
    }
    const style = preview ? `${att.contentStyle};flex:1 1 auto;align-self:stretch;margin:0 0 16px;min-width:0` : att.contentStyle;
    if ((att.content.getAttribute('style') || '') !== style) {
      if (style) att.content.setAttribute('style', style); else att.content.removeAttribute('style');
    }
    const frameDisplay = preview ? 'block' : 'none';
    if (att.frame.style.display !== frameDisplay) att.frame.style.display = frameDisplay;
    const text = att.toggle?.querySelector('.bolt-button-text');
    const label = preview ? '原始碼' : (att.kind === 'md' ? 'Markdown 預覽' : '完整預覽');
    if (text && text.textContent !== label) {
      text.textContent = label;
      att.toggle.title = preview ? '改看 Azure DevOps 原本的原始碼檢視' : '以啟用 JavaScript 的 sandbox 顯示渲染後的內容';
      att.toggle.querySelector('.fabric-icon').className = `left-icon flex-noshrink fabric-icon medium ${preview ? 'ms-Icon--Code' : 'ms-Icon--View'}`;
    }
  }

  // 標題列右側的「原始碼 / 預覽」切換鈕（沿用 ADO 的 bolt-button 樣式；標題列由 React 管理，被重繪時補回）
  function ensureAttachmentToggle(actions) {
    if (!actions || (att.toggle && att.toggle.parentElement === actions)) return;
    att.toggle?.remove();
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'bolt-button bolt-icon-button enabled subtle bolt-focus-treatment';
    btn.innerHTML = '<span class="fluent-icons-enabled"><span aria-hidden="true" class="left-icon flex-noshrink fabric-icon medium"></span></span><span class="bolt-button-text body-m"></span>';
    btn.addEventListener('click', () => {
      if (!att) return;
      if (attSourceKeys.has(att.key)) attSourceKeys.delete(att.key); else attSourceKeys.add(att.key);
      applyAttachmentMode();
    });
    actions.prepend(btn);
    att.toggle = btn;
  }

  function mountAttachmentFrame(p, key, kind, url) {
    const f = document.createElement('iframe');
    f.setAttribute(ATT_FRAME_ATTR, '1');
    // 刻意不加 allow-same-origin：附件網頁的腳本無法存取 Azure DevOps 的 cookie / session
    f.setAttribute('sandbox', 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals');
    f.setAttribute('allow', 'fullscreen');
    f.setAttribute('allowfullscreen', '');
    f.title = p.name;
    const bg = kind === 'md' && adoTheme() === 'dark' ? '#1b1b1f' : '#fff';
    f.style.cssText = `display:block;width:100%;height:100%;border:0;background:${bg}`;
    f.src = url; // blob URL 在對話框開啟期間保留：React 重建內容節點或切回同一份附件時直接重掛（關閉時才 revoke）
    p.content.appendChild(f);
    att = { key, kind, content: p.content, contentStyle: p.content.getAttribute('style') || '', frame: f, toggle: null };
    ensureAttachmentToggle(p.actions);
    applyAttachmentMode();
  }

  // 由 MutationObserver 持續呼叫：對話框開關、左右切換附件、React 重繪內容 / 標題列都在這裡收斂
  function reconcileAttachmentPreview() {
    const p = attachmentModalParts();
    if (!p) {
      // 對話框關了：清掉狀態與快取（附件可能被新增 / 刪除，下次開啟重新查）
      clearAttachmentPreview();
      attRelations = null;
      // 附件預覽沒有上一頁歷史（不同於 navUrls），iframe 已移除，可以釋放 blob 文件的記憶體
      for (const u of attDocs.values()) URL.revokeObjectURL(u);
      attDocs.clear();
      attFailed.clear();
      attSourceKeys.clear();
      return;
    }
    if (!p.content || !p.name) return; // React 重繪中，等下一次變動
    const id = workItemId();
    const kind = attKindOf(p.name);
    const k = kind && id ? attachmentKey(id, p) : null;
    const key = k ? k.key : null;
    if (att && (att.key !== key || att.content !== p.content || !att.frame.isConnected)) clearAttachmentPreview();
    if (!kind || !id) return;
    if (!k) {
      // 還不能判斷是哪一份附件：清單取回中，或重名但原始碼尚未顯示（等 DOM 變動）就先等；
      // 清單還沒抓就先抓，回來後重新判斷。失敗記在 `${id}|${name}`，不在每次 DOM 變動時重試
      const base = `${id}|${looseText(p.name)}`;
      if (attRelations?.id === id || attFailed.has(base)) return;
      attachmentRelations(id).then(
        () => reconcileAttachmentPreview(),
        (e) => {
          attFailed.add(base);
          console.warn('[Azure DevOps HTML Preview] 附件預覽失敗：', e);
          reconcileAttachmentPreview();
        },
      );
      return;
    }
    if (att) {
      ensureAttachmentToggle(p.actions);
      applyAttachmentMode();
      return;
    }
    const url = attDocs.get(key);
    if (url) { mountAttachmentFrame(p, key, kind, url); return; }
    if (attPending.has(key) || attFailed.has(key)) return;
    attPending.add(key);
    const { name } = p;
    (async () => {
      try {
        const source = await attachmentSource(id, name, k.shown);
        attDocs.set(key, docBlobUrl(buildAttachmentDocument(kind, name, source, getNonce())));
      } catch (e) {
        attFailed.add(key);
        console.warn('[Azure DevOps HTML Preview] 附件預覽失敗：', e);
      } finally {
        attPending.delete(key);
      }
      reconcileAttachmentPreview(); // 組好後依「當下」的對話框狀態掛上（使用者可能已切到別的附件）
    })();
  }

  // iframe 有焦點時 Esc 送不到 ADO 的對話框：預覽文件轉送過來，這裡按下對話框的 ×
  window.addEventListener('message', (ev) => {
    if (ev.data?.type !== 'ado-att-escape' || !att || ev.source !== att.frame.contentWindow) return;
    attachmentModalParts()?.close?.click();
  });

  // ---------- 按鈕 ----------
  function makeButton(label, title, action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.title = title;
    btn.textContent = label;
    btn.style.cssText =
      'padding:5px 12px;border-radius:4px;border:1px solid #0078d4;background:#0078d4;' +
      'color:#fff;cursor:pointer;font-size:13px;line-height:1.4;white-space:nowrap';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = LOADING_LABEL;
      try {
        await action();
        btn.textContent = label;
      } catch (e) {
        const detail = String(e?.message ?? e);
        btn.textContent = /Extension context invalidated/i.test(detail)
          ? EXTENSION_UPDATED_LABEL
          : message('previewRetry', detail);
      } finally {
        btn.disabled = false;
      }
    });
    return btn;
  }

  function ensureButtons() {
    reconcileInlinePreview();
    const info = parseLocation();
    const tabbar = document.querySelector('.bolt-tabbar');
    const existing = document.getElementById(WRAP_ID);
    if (!info || !tabbar) { existing?.remove(); return; }
    maybeAutoPreview(info);
    // 同一個頁籤列、同一種檔案類型就不重建（在 .html 與 .md 之間切換時要換按鈕文字）
    if (existing && existing.parentElement === tabbar && existing.dataset.kind === info.kind) return;
    existing?.remove();
    const labels = LABELS[info.kind];
    const wrap = document.createElement('div');
    wrap.id = WRAP_ID;
    wrap.dataset.kind = info.kind;
    wrap.style.cssText = 'margin-left:auto;align-self:center;flex-shrink:0;display:flex;gap:8px';
    wrap.append(
      makeButton(labels.inline, labels.inlineTitle, renderInline),
      makeButton(labels.window, labels.windowTitle, openWindow),
    );
    tabbar.appendChild(wrap);
  }

  // Azure DevOps 是 SPA，切換檔案 / 分頁時 DOM 會重建；工作項目的附件對話框也在這裡偵測
  function onDomChange() {
    ensureButtons();
    reconcileAttachmentPreview();
  }
  new MutationObserver(onDomChange).observe(document.body, { childList: true, subtree: true, characterData: true });
  onDomChange();
})();
