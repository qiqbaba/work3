  /* ============================================================
     12.1 票据工作台
     按 PyWork2 的银行回单 / 承兑汇票 / 发票管理 / 系统设置四页 UI 迁移。
     所有识别、排序、命名、导出都在浏览器内调用 05b 分区的本地算法完成。
     ============================================================ */
  const BILL_PAGES = {
    bank: { title: '银行回单识别', subtitle: '批量识别，自动汇总金额' },
    acceptance: { title: '承兑汇票识别', subtitle: '批量识别，提取票面信息' },
    invoice: { title: '发票识别与管理', subtitle: '批量排序、重命名与合并' },
    compare: { title: '三方对比', subtitle: '税务局 / K3 / HBS 发票信息核对' },
    settings: { title: '系统设置', subtitle: '识别方式与本机数据配置' },
  };
  /* 票据四个业务功能与快捷区卡片的对应关系；系统设置不进入最近使用 / 置顶 */
  const BILL_PAGE_QUICK_IDS = {
    bank: 'bill-bank',
    acceptance: 'bill-acceptance',
    invoice: 'bill-invoice',
    compare: 'bill-compare',
  };
  const BILL_SUPPORTED = /\.(pdf|ofd|png|jpg|jpeg|bmp|gif|webp|tif|tiff)$/i;
  const billQ = id => document.getElementById('bill-' + id);
  const billView = document.getElementById('billAppView');
  const billState = {
    page: 'bank',
    config: { configured: false, secret_id: '', secret_key: '' },
    recognizeMode: 'auto', // auto | local | cloud
    bills: {
      bank_slip: { files: [], results: [], running: false, cancel: false, filter: 'all' },
      acceptance: { files: [], results: [], running: false, cancel: false, filter: 'all' },
    },
    acceptanceTab: 'info', // info | return
    invoiceTab: 'info', // info | voucher
    returnTicket: { files: [], results: [], analyses: [], running: false, cancel: false, text: '' },
    invoice: {
      folder: '', includeSub: false, files: [], sourceFiles: [], records: [], preview: [], previewError: '', renamedNames: {},
      running: false, merging: false, cancel: false, filterText: '', filterStatus: 'all',
      order: { file: null, file_name: '', sheets: [], candidates: [], selected: null },
      sortNotice: { missing: [], unmatched: [], failed: [], matched: 0, total: 0 },
    },
    compare: { tax: null, k3: null, hbs: null, diffs: [], rows: [], filter: 'all', sort: { key: '', dir: '' }, running: false, summary: '' },
    voucher: {
      folder: '', includeSub: false, files: [], sourceFiles: [], records: [],
      running: false, cancel: false, stamping: false,
      excel: { name: '', map: {}, count: 0, duplicates: 0 },
    },
  };
  let billConfirmResolver = null;
  let billModalReturnFocus = null;
  let billPreviewTimer = 0;

  function billAnyBusy() {
    return !!(
      billState.bills.bank_slip.running
      || billState.bills.acceptance.running
      || billState.returnTicket.running
      || billState.invoice.running
      || billState.invoice.merging
      || billState.voucher.running
      || billState.voucher.stamping
      || billState.compare.running
    );
  }
  let billSortTimer = 0;
  let billTemplateDragIndex = -1;
  let billTemplateDragActive = false;
  let billBound = false;

  function billToast(message, type, timeout) {
    // 与工具箱共用同一套可访问提示，不再维护第二套 Toast 样式与播报规则。
    return showToast(message, type || 'info', timeout);
  }
  function billStatusInfo(status) {
    if (status === '识别成功') return 'bill-status-success';
    if (status === '识别失败') return 'bill-status-failed';
    if (status === '识别中' || status === '本地解析中') return 'bill-status-running';
    if (status === '本地解析' || status === '号码已提取') return 'bill-status-local';
    return 'bill-status-pending';
  }
  function billSetStatus(prefix, text) {
    const el = billQ(prefix + '-status');
    if (!el) return;
    el.textContent = text;
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
  }
  function billSetProgress(prefix, ratio) {
    const fill = billQ(prefix + '-progress-fill');
    if (!fill) return;
    const value = Math.max(0, Math.min(1, Number(ratio) || 0));
    const percent = Math.round(value * 100);
    fill.style.width = percent + '%';
    // 空闲时折起进度条，避免常驻一条空灰线看起来像坏掉
    const bar = fill.parentElement;
    if (!bar) return;
    bar.classList.toggle('has-progress', value > 0);
    bar.classList.toggle('is-done', value >= 1);
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-valuenow', String(percent));
  }
  /* 进度文字前的识别方式提示：只列出本次任务真正会跑到的环节（文件名 → 二维码 → 云端 OCR），
     避免「仅本地」或未配置密钥时仍标着云端，让人误以为文件被上传。 */
  function billRecognizeMethodText(opts) {
    const o = opts || {};
    const parts = ['文件名识别'];
    if (o.useQr !== false) parts.push('发票二维码识别');
    if (o.cloud) parts.push('云端OCR');
    return parts.join(' + ');
  }
  /* 文件名里已带 20 位号码时号码就直接来自文件名（PDF 文本层够用时连二维码都不会渲染），
     只有图片和文件名中没有号码的文件才真的需要二维码，状态里不该虚报这一环。 */
  function billFileNeedsQr(name) {
    return billIsImage(name) || !billExtractFilenameNumber(name);
  }
  function billFileExt(name) {
    const parts = String(name || '').split('.');
    return (parts.length > 1 ? parts.pop() : 'FILE').toUpperCase().slice(0, 4);
  }
  function billOcrList(text) {
    try { return billParseOcrInput(text); } catch (e) { billToast(e.message, 'error'); return []; }
  }
  function billActiveOcrText() {
    // 本页输入优先于系统设置中的全局 JSON，避免局部输入被静默忽略。
    if (billState.page === 'bank' || billState.page === 'acceptance') {
      if (billState.page === 'acceptance' && billState.acceptanceTab === 'return') {
        const ret = billQ('return-ocr-json');
        if (ret && ret.value.trim()) return ret.value;
      }
      const local = billQ(billState.page + '-ocr-json');
      if (local && local.value.trim()) return local.value;
    }
    const global = billQ('ocr-json');
    return global && global.value.trim() ? global.value : '';
  }

  function billGlobalOcrAvailable() {
    const global = billQ('ocr-json');
    return !!(global && global.value.trim());
  }
  function billCloudReady() {
    return !!(billState.config.configured && billState.config.secret_id && billState.config.secret_key);
  }
  /* 识别模式下拉：auto=有密钥走云端否则本机；local=强制本机；cloud=优先云端（无密钥回退本机） */
  function billCloudAllowed() {
    return billState.recognizeMode !== 'local' && billCloudReady();
  }
  function billSetRecognizeMode(mode) {
    billState.recognizeMode = ['auto', 'local', 'cloud'].includes(mode) ? mode : 'auto';
    const select = billQ('recognize-mode');
    if (select) select.value = billState.recognizeMode;
    try { localStorage.setItem('officetoolbox.billRecognizeMode', billState.recognizeMode); } catch (e) { /* ignore */ }
    billUpdateOcrSourceHints();
    billUpdateInvoiceControls();
  }
  function billLoadRecognizeMode() {
    let saved = 'auto';
    try { saved = localStorage.getItem('officetoolbox.billRecognizeMode') || 'auto'; } catch (e) { /* ignore */ }
    billSetRecognizeMode(saved);
  }

  function billUpdateOcrSourceHints() {
    const globalReady = billGlobalOcrAvailable();
    const cloudReady = billCloudAllowed();
    const sourceText = (localReady) => localReady || globalReady
      ? '已导入识别结果'
      : (cloudReady ? '云端识别' : '本机识别');
    ['bank', 'acceptance'].forEach(prefix => {
      const hint = billQ(prefix + '-ocr-source');
      if (!hint) return;
      const local = billQ(prefix + '-ocr-json');
      const localReady = !!(local && local.value.trim());
      hint.textContent = sourceText(localReady);
      hint.classList.toggle('is-global', !localReady && (globalReady || cloudReady));
    });
    const returnHint = billQ('return-ocr-source');
    if (returnHint) {
      const ret = billQ('return-ocr-json');
      const retReady = !!(ret && ret.value.trim());
      returnHint.textContent = sourceText(retReady);
      returnHint.classList.toggle('is-global', !retReady && (globalReady || cloudReady));
    }
    const invoiceHint = billQ('invoice-ocr-source');
    if (invoiceHint) {
      invoiceHint.textContent = sourceText(false);
      invoiceHint.classList.toggle('is-global', globalReady || cloudReady);
    }
    const invoiceCloud = billQ('invoice-recognize');
    if (invoiceCloud) {
      invoiceCloud.hidden = !(globalReady || cloudReady);
      invoiceCloud.textContent = globalReady ? '使用导入结果' : '云端识别';
      invoiceCloud.title = globalReady ? '使用已导入的识别结果' : '上传文件到腾讯云 OCR 识别';
    }
  }

  /* ---------------------------------------------------------------- 导航 */
  function billResetContentScroll() {
    const content = billView.querySelector('.bill-content');
    if (content) content.scrollTop = 0;
  }

  function billShowPage(page, options) {
    if (!BILL_PAGES[page]) return;
    billState.page = page;
    billView.querySelectorAll('.bill-nav-item').forEach(btn => {
      const active = btn.dataset.billPage === page;
      btn.classList.toggle('active', active);
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
    billView.querySelectorAll('.bill-page').forEach(section => {
      section.classList.toggle('active', section.id === 'bill-page-' + page);
    });
    billView.classList.toggle('bill-compare-active', page === 'compare');
    billQ('page-title').textContent = BILL_PAGES[page].title;
    billQ('page-subtitle').textContent = BILL_PAGES[page].subtitle;
    document.title = `${BILL_PAGES[page].title} · 票据`;
    billUpdateOcrSourceHints();
    billResetContentScroll();
    const quickId = BILL_PAGE_QUICK_IDS[page];
    if (quickId) recordRecent(quickId);
    billSyncPinButtons();
    if (document.body.classList.contains('bill-app-active') && !(options && options.fromRoute)) {
      syncRoute('#/bill/' + page);
    }
  }

  /* 侧栏图钉与首页置顶共用同一份持久化状态；首页取消置顶后再次进入时同步 */
  function billSyncPinButtons() {
    billView.querySelectorAll('[data-bill-pin]').forEach(btn => {
      const id = btn.dataset.billPin;
      const pinned = pinnedIds.includes(id);
      const tool = findQuickTool(id);
      const name = tool ? tool.name : '';
      btn.classList.toggle('active', pinned);
      btn.setAttribute('aria-pressed', String(pinned));
      btn.title = (pinned ? '取消置顶' : '置顶') + (name ? ' ' + name : '');
      btn.setAttribute('aria-label', btn.title);
    });
  }

  /* ------------------------------------------------------------ 系统设置 */
  function billLoadConfig() {
    let cloudProxy = '';
    try { cloudProxy = localStorage.getItem('officetoolbox.billCloudProxy') || ''; } catch (e) { /* ignore */ }
    try {
      const raw = JSON.parse(localStorage.getItem('officetoolbox.billConfig') || '{}');
      billState.config = {
        configured: !!(raw.secret_id && raw.secret_key),
        secret_id: raw.secret_id || '', secret_key: raw.secret_key || '',
        cloud_proxy: cloudProxy,
      };
    } catch (e) {
      // 存储里的 JSON 损坏时不能沿用内存中的旧密钥，否则界面与持久化状态不一致
      billState.config = { configured: false, secret_id: '', secret_key: '', cloud_proxy: cloudProxy };
    }
    billQ('secret-id').value = billState.config.secret_id;
    billQ('secret-key').value = billState.config.secret_key;
    billQ('cloud-proxy').value = cloudProxy;
    billUpdateConfigUI();
  }
  function billUpdateConfigUI() {
    const ok = billState.config.configured;
    const chip = billQ('config-chip');
    chip.textContent = ok ? '● 密钥已保存' : '● 本地模式';
    chip.classList.toggle('ok', ok);
    billQ('config-state-text').textContent = ok ? '密钥已保存' : '本地模式';
  }
  function billSaveConfig() {
    const id = billQ('secret-id').value.trim();
    const key = billQ('secret-key').value.trim();
    if (!id || !key) { billToast('请填写完整的 SecretId 和 SecretKey', 'warn'); return; }
    const proxyInput = billQ('cloud-proxy').value.trim();
    let proxy = '';
    if (proxyInput) {
      try {
        const url = new URL(proxyInput);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('bad protocol');
        proxy = url.origin;
      } catch (e) { billToast('API 代理地址需为 http:// 或 https:// 开头的有效地址', 'warn'); return; }
    }
    billState.config = { configured: true, secret_id: id, secret_key: key, cloud_proxy: proxy };
    try {
      localStorage.setItem('officetoolbox.billConfig', JSON.stringify(billState.config));
      if (proxy) localStorage.setItem('officetoolbox.billCloudProxy', proxy);
      else localStorage.removeItem('officetoolbox.billCloudProxy');
    } catch (e) { /* ignore */ }
    billQ('cloud-proxy').value = proxy;
    billUpdateConfigUI();
    billUpdateOcrSourceHints();
    billUpdateInvoiceControls();
    billToast('密钥已保存到本机，可开始云端识别', 'success');
  }
  function billClearConfig() {
    const cloudProxy = billState.config.cloud_proxy || '';
    billState.config = { configured: false, secret_id: '', secret_key: '', cloud_proxy: cloudProxy };
    try { localStorage.removeItem('officetoolbox.billConfig'); } catch (e) { /* ignore */ }
    billQ('secret-id').value = '';
    billQ('secret-key').value = '';
    billUpdateConfigUI();
    billUpdateOcrSourceHints();
    billUpdateInvoiceControls();
    billToast('本机保存的密钥已清除', 'success');
  }

  /* --------------------------------------------------- 银行回单 / 承兑汇票 */
  function billPrefixOf(mode) { return mode === 'bank_slip' ? 'bank' : 'acceptance'; }
  function billSetBillFiles(mode, files) {
    const bucket = billState.bills[mode];
    if (bucket.running) return;
    const list = Array.from(files || []).filter(f => BILL_SUPPORTED.test(f.name));
    bucket.files = list;
    bucket.results = [];
    bucket.filter = 'all';
    billRenderBillFiles(mode);
    billRenderBillResults(mode);
    billUpdateBillSummary(mode);
    billSetProgress(billPrefixOf(mode), 0);
    billSetStatus(billPrefixOf(mode), list.length ? `已选择 ${list.length} 个文件` : '请选择票据文件');
  }
  function billRenderBillFiles(mode) {
    const bucket = billState.bills[mode];
    const prefix = billPrefixOf(mode);
    billQ(prefix + '-file-list').innerHTML = bucket.files.map((file, i) => `
      <span class="bill-file-chip"><span class="bill-file-chip-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</span>
      <button class="bill-chip-x" type="button" data-remove="${i}" ${bucket.running ? 'disabled' : ''}>×</button></span>`).join('');
    billUpdateBillControls(mode);
  }
  function billPickKeyFields(items) {
    const keys = ['日期', '时间', '收款人', '付款人', 'Number', 'Date', '金额'];
    const picked = [];
    for (const item of items || []) {
      if (!Array.isArray(item)) continue;
      const name = String(item[0] || ''), value = String(item[1] || '');
      if (value && keys.some(k => name.includes(k)) && picked.length < 4) picked.push([name, value]);
    }
    return picked;
  }
  function billCardHtml(result) {
    const name = result.file_name || '未知文件';
    const icon = billFileExt(name);
    if (result.pending) {
      return `<article class="bill-result-card"><div class="bill-result-head"><div class="bill-file-icon">${icon}</div>
        <div class="bill-result-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
        <span class="bill-status bill-status-running">识别中</span></div>
        <div class="bill-result-pending"><span class="bill-mini-spinner"></span>${billCloudAllowed() ? '正在云端识别票据…' : '正在解析本地票据…'}</div></article>`;
    }
    if (!result.ok) {
      return `<article class="bill-result-card"><div class="bill-result-head"><div class="bill-file-icon error">${icon}</div>
        <div class="bill-result-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
        <span class="bill-status bill-status-failed">识别失败</span></div>
        <div class="bill-result-error">${escapeHtml(result.error || '识别失败')}</div></article>`;
    }
    const fields = billPickKeyFields(result.items);
    const kv = fields.length
      ? fields.map(([k, v]) => `<div class="bill-kv"><div class="bill-kv-name">${escapeHtml(k)}</div>
          <div class="bill-kv-value" title="${escapeHtml(v)}">${escapeHtml(v)}</div></div>`).join('')
      : '<div class="bill-kv"><div class="bill-kv-name">提示</div><div class="bill-kv-value">未提取到关键字段</div></div>';
    const rows = (result.items || []).map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`).join('')
      || '<tr><td>提示</td><td>没有可显示的字段</td></tr>';
    return `<article class="bill-result-card"><div class="bill-result-head"><div class="bill-file-icon">${icon}</div>
      <div class="bill-result-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
      <div class="bill-result-amount">¥${billFormatAmount(result.amount)}</div></div>
      <div class="bill-result-body"><div class="bill-kv-grid">${kv}</div>
      <button class="bill-link-btn" type="button" data-details="1" aria-expanded="false">查看详情</button></div>
      <div class="bill-result-details"><table><tbody>${rows}</tbody></table></div></article>`;
  }
  function billRenderBillResults(mode) {
    const bucket = billState.bills[mode];
    const prefix = billPrefixOf(mode);
    const finished = bucket.results.filter(r => r && !r.pending);
    const count = billQ(prefix + '-results-count');
    count.textContent = finished.length + ' 条';
    count.setAttribute('aria-live', 'polite');
    const box = billQ(prefix + '-results');
    const filter = bucket.filter || 'all';
    billQ(prefix + '-filters').querySelectorAll('[data-bill-filter]').forEach(button => {
      const active = button.dataset.billFilter === filter;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    if (!bucket.results.length) {
      box.innerHTML = '<div class="bill-empty-state"><strong>还没有识别结果</strong><span>选择票据文件后点击「开始识别」</span></div>';
      return;
    }
    const visible = bucket.results.filter(result => {
      if (filter === 'success') return !result.pending && result.ok;
      if (filter === 'failed') return !result.pending && !result.ok;
      return true;
    });
    if (!visible.length) {
      box.innerHTML = '<div class="bill-empty-state">当前筛选下没有结果。</div>';
      return;
    }
    box.innerHTML = visible.map(billCardHtml).join('');
  }
  function billUpdateBillControls(mode) {
    const bucket = billState.bills[mode];
    const prefix = billPrefixOf(mode);
    const finished = bucket.results.filter(r => r && !r.pending);
    const recognize = billQ(prefix + '-recognize');
    const stop = billQ(prefix + '-stop');
    const exportBtn = billQ(prefix + '-export');
    const clear = billQ(prefix + '-clear');
    recognize.disabled = bucket.running || !bucket.files.length;
    stop.disabled = !bucket.running;
    stop.hidden = !bucket.running;
    exportBtn.disabled = bucket.running || !finished.length;
    exportBtn.hidden = !finished.length;
    clear.disabled = bucket.running || (!bucket.files.length && !bucket.results.length);
    clear.hidden = !bucket.files.length && !bucket.results.length;
    billQ(prefix + '-dropzone').classList.toggle('disabled', bucket.running);
    billQ(prefix + '-dropzone').setAttribute('aria-disabled', String(bucket.running));
    const actionGrid = recognize.closest('.bill-action-grid');
    if (actionGrid) {
      const visibleCount = Array.from(actionGrid.children).filter(child => !child.hidden).length;
      actionGrid.classList.toggle('single-action', visibleCount <= 1);
    }
  }
  function billUpdateBillSummary(mode) {
    const bucket = billState.bills[mode];
    const prefix = billPrefixOf(mode);
    const finished = bucket.results.filter(r => r && !r.pending);
    const success = finished.filter(r => r.ok);
    const total = success.reduce((s, r) => s + (Number(r.amount) || 0), 0);
    billQ(prefix + '-summary-count').textContent = `${success.length} / ${finished.length || bucket.files.length}`;
    billQ(prefix + '-summary-amount').textContent = '¥' + billFormatAmount(total);
  }
  async function billStartRecognition(mode) {
    const bucket = billState.bills[mode];
    if (bucket.running || !bucket.files.length) return;
    const prefix = billPrefixOf(mode);
    const ocrList = billOcrList(billActiveOcrText());
    bucket.running = true;
    bucket.cancel = false;
    bucket.filter = 'all';
    bucket.results = bucket.files.map(file => ({ pending: true, ok: false, file_name: file.name, items: [], amount: 0, error: '' }));
    billRenderBillFiles(mode);
    billRenderBillResults(mode);
    billUpdateBillSummary(mode);
    billSetProgress(prefix, 0);
    billSetStatus(prefix, '开始识别…');
    billUpdateBillControls(mode);
    for (let i = 0; i < bucket.files.length; i++) {
      if (bucket.cancel) break;
      const file = bucket.files[i];
      billSetStatus(prefix, `正在识别 ${i + 1}/${bucket.files.length}：${file.name}`);
      await new Promise(r => setTimeout(r, 0));
      let data;
      if (ocrList[i]) data = ocrList[i];
      else if (billCloudAllowed()) {
        data = await billCloudOcrFile(file, mode, billState.config);
        const cloudErr = billCloudError(data);
        if (cloudErr) data = { Error: cloudErr };
      } else {
        const analysis = await billAnalyzeFile(file, false);
        data = billLocalBillOcr(analysis, file);
        if (analysis.error) data.Error = analysis.error;
      }
      const parsed = billParseBillResult(data, mode === 'acceptance');
      bucket.results[i] = {
        pending: false, ok: parsed.ok && !parsed.error, file_name: file.name,
        items: parsed.items, amount: parsed.amount, error: parsed.error,
      };
      billRenderBillResults(mode);
      billUpdateBillSummary(mode);
      billSetProgress(prefix, (i + 1) / bucket.files.length);
    }
    const stopped = bucket.cancel;
    bucket.running = false;
    bucket.cancel = false;
    if (stopped) {
      bucket.results = bucket.results.map(result => result && result.pending
        ? { ...result, pending: false, ok: false, error: '任务已停止，此文件尚未识别' }
        : result);
      billRenderBillResults(mode);
      billUpdateBillSummary(mode);
    }
    billRenderBillFiles(mode);
    billUpdateBillControls(mode);
    const success = bucket.results.filter(r => r.ok).length;
    const completed = bucket.results.filter(r => !r.pending).length;
    billSetProgress(prefix, stopped
      ? (bucket.files.length ? completed / bucket.files.length : 0)
      : 1);
    if (stopped) {
      const bar = billQ(prefix + '-progress');
      if (bar) bar.classList.remove('is-done');
    }
    billSetStatus(prefix, stopped ? `已停止，完成 ${success}/${bucket.files.length}` : `识别完成：成功 ${success}/${bucket.files.length}`);
  }
  function billStopRecognition(mode) {
    const bucket = billState.bills[mode];
    if (!bucket.running) return;
    bucket.cancel = true;
    billQ(billPrefixOf(mode) + '-stop').disabled = true;
    billSetStatus(billPrefixOf(mode), '正在停止…');
  }
  function billClearBills(mode) {
    const bucket = billState.bills[mode];
    if (bucket.running) return;
    const prefix = billPrefixOf(mode);
    bucket.files = [];
    bucket.results = [];
    bucket.filter = 'all';
    billRenderBillFiles(mode);
    billRenderBillResults(mode);
    billUpdateBillSummary(mode);
    billSetProgress(prefix, 0);
    billSetStatus(prefix, '请选择票据文件');
  }
  async function billExportBills(mode) {
    const finished = billState.bills[mode].results.filter(r => r && !r.pending);
    if (!finished.length) { billToast('没有可导出的识别结果', 'warn'); return; }
    const blob = await billResultsToXlsx(finished);
    triggerDownload(blob, (mode === 'bank_slip' ? '银行回单' : '承兑汇票') + '识别结果.xlsx');
    billToast(`已导出 ${finished.length} 条记录`, 'success');
  }

  /* ---------------------------------------------- 承兑汇票：回头票识别 */
  const BILL_RETURN_EXAMPLE = [
    '出票人：甲公司',
    '背书人：乙公司 -> 被背书人：丙公司',
    '背书人：甲公司',
    '被背书人：丁公司',
  ].join('\n');

  function billShowAcceptanceTab(tab) {
    const next = tab === 'return' ? 'return' : 'info';
    billState.acceptanceTab = next;
    billView.querySelectorAll('[data-acceptance-tab]').forEach(btn => {
      const active = btn.dataset.acceptanceTab === next;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;
    });
    ['info', 'return'].forEach(name => {
      const panel = billQ('acceptance-panel-' + name);
      if (!panel) return;
      panel.classList.toggle('active', name === next);
      panel.hidden = name !== next;
    });
    billResetContentScroll();
  }

  function billShowInvoiceTab(tab) {
    const next = tab === 'voucher' ? 'voucher' : 'info';
    billState.invoiceTab = next;
    billView.querySelectorAll('[data-invoice-tab]').forEach(btn => {
      const active = btn.dataset.invoiceTab === next;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;
    });
    ['info', 'voucher'].forEach(name => {
      const panel = billQ('invoice-panel-' + name);
      if (!panel) return;
      panel.classList.toggle('active', name === next);
      panel.hidden = name !== next;
    });
    if (next === 'voucher') {
      billRenderVoucherTable();
      billUpdateVoucherSummary();
      billUpdateVoucherControls();
    }
    billResetContentScroll();
  }
  function billReturnText() {
    const input = billQ('return-chain-input');
    return input ? input.value : '';
  }
  function billSetReturnFiles(files) {
    const bucket = billState.returnTicket;
    if (bucket.running) return;
    const list = Array.from(files || []).filter(f => BILL_SUPPORTED.test(f.name));
    bucket.files = list;
    bucket.results = [];
    bucket.analyses = [];
    bucket.cancel = false;
    billRenderReturnFiles();
    billRenderReturnResult();
    billSetReturnSummary();
    billSetProgress('return', 0);
    billSetStatus('return', list.length ? `已选择 ${list.length} 个文件` : '请选择票据文件');
  }
  function billRenderReturnFiles() {
    const bucket = billState.returnTicket;
    const box = billQ('return-file-list');
    if (!box) return;
    box.innerHTML = bucket.files.map((file, i) => `
      <span class="bill-file-chip"><span class="bill-file-chip-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</span>
      <button class="bill-chip-x" type="button" data-remove="${i}" ${bucket.running ? 'disabled' : ''}>×</button></span>`).join('');
    billUpdateReturnControls();
  }
  function billUpdateReturnControls() {
    const bucket = billState.returnTicket;
    const hasInput = !!(bucket.files.length || billReturnText().trim());
    const check = billQ('return-check');
    const stop = billQ('return-stop');
    const exportBtn = billQ('return-export');
    const clear = billQ('return-clear');
    const zone = billQ('return-dropzone');
    if (check) check.disabled = bucket.running || !hasInput;
    if (stop) { stop.disabled = !bucket.running; stop.hidden = !bucket.running; }
    if (exportBtn) exportBtn.disabled = bucket.running || !bucket.analyses.length;
    if (clear) clear.disabled = bucket.running || (!hasInput && !bucket.analyses.length);
    if (zone) {
      zone.classList.toggle('disabled', bucket.running);
      zone.setAttribute('aria-disabled', String(bucket.running));
    }
    if (check) {
      const actionGrid = check.closest('.bill-action-grid');
      if (actionGrid) {
        const visibleCount = Array.from(actionGrid.children).filter(child => !child.hidden).length;
        actionGrid.classList.toggle('single-action', visibleCount <= 1);
      }
    }
  }
  function billSetReturnSummary() {
    const bucket = billState.returnTicket;
    const finished = bucket.results.filter(r => r && !r.pending);
    const success = finished.filter(r => r.ok);
    const analyses = bucket.analyses || [];
    const totalEl = billQ('return-summary-total');
    const total = analyses.reduce((sum, a) => sum + (a.total || 0), 0)
      || success.reduce((s, r) => s + (r.companies || []).length, 0);
    const duplicateCount = analyses.reduce((sum, a) => sum + (a.duplicates || []).length, 0);
    const riskCount = analyses.filter(a => a.isReturnTicket).length;
    const files = billQ('return-summary-files');
    const dup = billQ('return-summary-duplicates');
    const verdict = billQ('return-summary-verdict');
    if (files) files.textContent = `${success.length} / ${bucket.files.length || finished.length}`;
    if (totalEl) totalEl.textContent = String(total);
    if (dup) dup.textContent = String(duplicateCount);
    if (!verdict) return;
    verdict.classList.remove('risk', 'safe');
    if (!analyses.length) { verdict.textContent = '待检测'; return; }
    if (riskCount) {
      verdict.textContent = riskCount > 1 ? `${riskCount} 张疑似回头票` : '疑似回头票';
      verdict.classList.add('risk');
    } else {
      verdict.textContent = '未发现重复';
      verdict.classList.add('safe');
    }
  }
  function billRenderReturnResult() {
    const bucket = billState.returnTicket;
    const box = billQ('return-results');
    if (!box) return;
    const analyses = bucket.analyses || [];
    const duplicateCount = analyses.reduce((sum, a) => sum + (a.duplicates || []).length, 0);
    const count = billQ('return-results-count');
    if (count) {
      count.textContent = `${bucket.results.length} 个文件`
        + (duplicateCount ? ` · ${duplicateCount} 家重复公司` : '');
    }
    if (!bucket.results.length && !analyses.length) {
      box.innerHTML = '<div class="bill-empty-state"><strong>还没有识别结果</strong><span>选择票据文件后点击「开始识别」</span></div>';
      return;
    }
    const issueCards = bucket.results.filter(r => r && (r.pending || !r.ok)).map(result => {
      const name = result.file_name || '未知文件';
      const icon = billFileExt(name);
      if (result.pending) {
        return `<article class="bill-result-card"><div class="bill-result-head"><div class="bill-file-icon">${icon}</div>
          <div class="bill-result-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
          <span class="bill-status bill-status-running">识别中</span></div>
          <div class="bill-result-pending"><span class="bill-mini-spinner"></span>正在提取背书记录…</div></article>`;
      }
      return `<article class="bill-result-card risk"><div class="bill-result-head"><div class="bill-file-icon error">${icon}</div>
        <div class="bill-result-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
        <span class="bill-status bill-status-failed">识别失败</span></div>
        <div class="bill-result-error">${escapeHtml(result.error || '识别失败')}</div></article>`;
    }).join('');
    const analysisCards = analyses.map((analysis, i) => {
      const duplicateMap = new Map();
      (analysis.duplicates || []).forEach(d => d.positions.forEach(pos => duplicateMap.set(pos, d)));
      const chainHtml = (analysis.chain || []).map(item => {
        const duplicate = duplicateMap.has(item.position);
        return `<span class="bill-chain-node${duplicate ? ' duplicate' : ''}" title="第 ${item.position} 手">${item.position}. ${escapeHtml(item.name)}</span>`;
      }).join('<span class="bill-chain-arrow" aria-hidden="true">→</span>');
      const duplicateText = (analysis.duplicates || []).map(d =>
        `${escapeHtml(d.name)}（第 ${d.positions.join('、')} 手，共 ${d.positions.length} 次）`).join('；');
      const bodyText = duplicateText
        ? `重复主体：${duplicateText}`
        : `共 ${analysis.total} 个流转主体，均为首次出现。`;
      const source = analysis.source || `票据 ${i + 1}`;
      const icon = source === '手动补充' ? '手' : billFileExt(source);
      return `<article class="bill-result-card${analysis.isReturnTicket ? ' risk' : ''}">
        <div class="bill-result-head">
          <div class="bill-file-icon">${icon}</div>
          <div class="bill-result-name" title="${escapeHtml(source)}">票据 ${i + 1}：${escapeHtml(source)}</div>
          <span class="bill-status ${analysis.isReturnTicket ? 'bill-status-failed' : 'bill-status-success'}">${analysis.isReturnTicket ? '疑似回头票' : '正常'}</span>
        </div>
        <div class="bill-result-body">
          <div class="bill-chain">${chainHtml}</div>
          <div class="bill-duplicate-positions">${bodyText}</div>
        </div>
      </article>`;
    }).join('');
    box.innerHTML = analysisCards + issueCards
      || '<div class="bill-empty-state"><strong>还没有识别结果</strong><span>请选择票据文件并点击「开始识别」</span></div>';
  }
  function billSetReturnText(text) {
    const input = billQ('return-chain-input');
    if (!input) return;
    input.value = billText(text || '');
    billState.returnTicket.text = input.value;
    billState.returnTicket.analyses = [];
    billRenderReturnResult();
    billSetReturnSummary();
    billUpdateReturnControls();
    billSetStatus('return', input.value.trim()
      ? (billState.returnTicket.files.length ? '已补充背书链，点击「开始识别」重新检测' : '已填写背书链，点击「开始识别」')
      : (billState.returnTicket.files.length ? '已选择票据文件' : '请选择票据文件'));
  }
  async function billRunReturnCheck() {
    const bucket = billState.returnTicket;
    if (bucket.running) return;
    const manualCompanies = billParseEndorsementChain(billReturnText());
    if (!bucket.files.length && !manualCompanies.length) {
      billToast('请选择票据文件，或在高级选项中补充背书链', 'warn');
      return;
    }
    const ocrList = billOcrList(billActiveOcrText());
    bucket.running = true;
    bucket.cancel = false;
    bucket.analyses = [];
    bucket.results = bucket.files.map(file => ({ pending: true, ok: false, file_name: file.name, companies: [], error: '' }));
    billRenderReturnFiles();
    billRenderReturnResult();
    billSetReturnSummary();
    billUpdateReturnControls();
    billSetProgress('return', 0);
    billSetStatus('return', '开始识别…');
    for (let i = 0; i < bucket.files.length; i++) {
      if (bucket.cancel) break;
      const file = bucket.files[i];
      billSetStatus('return', `正在识别 ${i + 1}/${bucket.files.length}：${file.name}`);
      await new Promise(r => setTimeout(r, 0));
      let companies = [];
      let error = '';
      try {
        if (ocrList[i]) {
          companies = billExtractCompaniesFromOcrData(ocrList[i]);
        } else if (billCloudAllowed()) {
          const data = await billCloudOcrFile(file, 'acceptance', billState.config);
          const cloudErr = billCloudError(data);
          if (cloudErr) error = cloudErr;
          else companies = billExtractCompaniesFromOcrData(data);
        } else {
          const analysis = await billAnalyzeFile(file, false, { allPages: true });
          if (analysis.error) error = analysis.error;
          else {
            companies = billParseEndorsementChain(analysis.text, { strict: true });
            if (!companies.length) {
              companies = billCollapseEndorsementChain(
                billEndorsementDataToCompanies(billLocalBillOcr(analysis, file), { endorsementOnly: true }));
            }
          }
        }
        if (!error && !companies.length) error = '未识别到背书 / 转让主体';
      } catch (e) {
        error = '识别失败：' + (e && e.message ? e.message : e);
      }
      bucket.results[i] = {
        pending: false, ok: !error && companies.length > 0,
        file_name: file.name, companies, error,
      };
      billRenderReturnResult();
      billSetReturnSummary();
      billSetProgress('return', (i + 1) / bucket.files.length);
    }
    const stopped = bucket.cancel;
    bucket.running = false;
    bucket.cancel = false;
    if (stopped) {
      bucket.results = bucket.results.map(result => result && result.pending
        ? { ...result, pending: false, ok: false, error: '任务已停止，此文件尚未识别' }
        : result);
    }
    const analyses = bucket.results.filter(r => r.ok).map(r => ({
      source: r.file_name || '未知文件',
      ...billDetectEndorsementDuplicates(r.companies || []),
    }));
    if (manualCompanies.length) {
      analyses.push({ source: '手动补充', ...billDetectEndorsementDuplicates(manualCompanies) });
    }
    bucket.analyses = analyses;
    const riskCount = analyses.filter(a => a.isReturnTicket).length;
    const duplicateCount = analyses.reduce((sum, a) => sum + a.duplicates.length, 0);
    if (analyses.length) {
      const riskText = riskCount ? `${riskCount} 张疑似回头票` : '未发现重复';
      const text = stopped
        ? `已停止，完成 ${bucket.results.filter(r => r.ok).length}/${bucket.files.length}；${riskText}`
        : `识别完成：${analyses.length} 张票据，${riskText}`;
      billSetStatus('return', text);
      billToast(riskCount
        ? `${riskCount} 张票据发现 ${duplicateCount} 家重复公司，疑似回头票`
        : '未发现重复公司', riskCount ? 'warn' : 'success');
    } else {
      billSetStatus('return', stopped ? '已停止，未获得可检测的背书记录' : '未识别到背书记录，可在高级选项中手动补充');
      billToast('未识别到背书记录', 'warn');
    }
    billRenderReturnFiles();
    billRenderReturnResult();
    billSetReturnSummary();
    billUpdateReturnControls();
    billSetProgress('return', stopped
      ? (bucket.files.length ? bucket.results.filter(r => !r.pending).length / bucket.files.length : 0)
      : 1);
    if (stopped) {
      const bar = billQ('return-progress');
      if (bar) bar.classList.remove('is-done');
    }
  }
  function billStopReturnCheck() {
    const bucket = billState.returnTicket;
    if (!bucket.running) return;
    bucket.cancel = true;
    const stop = billQ('return-stop');
    if (stop) stop.disabled = true;
    billSetStatus('return', '正在停止…');
  }
  function billClearReturn() {
    const bucket = billState.returnTicket;
    if (bucket.running) return;
    bucket.files = [];
    bucket.results = [];
    bucket.analyses = [];
    bucket.cancel = false;
    bucket.text = '';
    ['return-chain-input', 'return-ocr-json'].forEach(id => {
      const input = billQ(id);
      if (input) input.value = '';
    });
    billRenderReturnFiles();
    billRenderReturnResult();
    billSetReturnSummary();
    billSetProgress('return', 0);
    billSetStatus('return', '请选择票据文件');
    billUpdateReturnControls();
    billToast('已清空票据与背书记录', 'success');
  }
  function billReturnCompaniesFromInfo() {
    const chains = [];
    const results = billState.bills.acceptance.results.filter(r => r && !r.pending && r.ok);
    results.forEach(result => {
      const companies = [];
      (result.items || []).forEach(([key, value]) => {
        if (BILL_ENDORSEMENT_CHAIN_KEYS.test(billText(key))) billPushEndorsementCompany(value, companies, true);
      });
      if (companies.length) {
        chains.push({ source: result.file_name || '信息识别', companies: billCollapseEndorsementChain(companies) });
      }
    });
    if (!chains.length) {
      billOcrList(billActiveOcrText()).forEach((data, i) => {
        const companies = billExtractCompaniesFromOcrData(data);
        if (companies.length) chains.push({ source: `识别结果 ${i + 1}`, companies });
      });
    }
    return chains;
  }
  function billImportReturnFromInfo() {
    const chains = billReturnCompaniesFromInfo();
    if (!chains.length) {
      billToast('信息识别结果中未找到背书相关字段，请手动补充', 'warn');
      return;
    }
    if (chains.length > 1) {
      billToast('信息识别包含多张票据，请逐张导入后再检测，避免将不同汇票合并分析', 'warn', 6000);
      return;
    }
    billSetReturnText(chains[0].companies.join('\n'));
    billShowAcceptanceTab('return');
    billToast(`已导入 ${chains[0].companies.length} 个流转主体，点击「开始识别」完成检测`, 'success');
  }
  async function billExportReturnResult() {
    const bucket = billState.returnTicket;
    const analyses = bucket.analyses || [];
    if (!analyses.length || !analyses.some(a => (a.chain || []).length)) {
      billToast('请先完成回头票识别', 'warn');
      return;
    }
    const detailRows = [];
    const duplicateRows = [];
    analyses.forEach(analysis => {
      (analysis.chain || []).forEach(item => {
        const duplicate = (analysis.duplicates || []).find(d => d.normalized === item.normalized);
        detailRows.push([analysis.source, item.position, item.name,
          duplicate ? '是' : '否', duplicate ? duplicate.positions.join('、') : '']);
      });
      (analysis.duplicates || []).forEach(d => {
        duplicateRows.push([analysis.source, d.name, d.positions.join('、'), d.positions.length]);
      });
    });
    const fileRows = bucket.results.map(r => [
      r.file_name,
      r.pending ? '识别中' : (r.ok ? '成功' : '失败'),
      (r.companies || []).length,
      r.error || '',
    ]);
    const blob = await buildXlsxBlob([
      billGridSheet('背书明细', ['来源票据', '序号', '公司/主体', '是否重复', '重复位置'], detailRows),
      billGridSheet('重复公司', ['来源票据', '公司名称', '出现位置', '出现次数'], duplicateRows),
      billGridSheet('文件识别', ['文件', '状态', '主体数', '错误原因'], fileRows),
    ]);
    triggerDownload(blob, '回头票识别结果.xlsx');
    billToast(`已导出 ${detailRows.length} 条流转记录`, 'success');
  }

  /* ------------------------------------------------------------- 发票管理 */
  /* 文件夹选择仍用 <input webkitdirectory>：Chrome 会弹一次「将 N 个文件上传到此网站」
     的系统确认框，页面无法关闭。拖入文件夹则不经过任何确认框，也不触发目录授权提示；
     递归读取用 webkitGetAsEntry，拿到的 File 同样补上 webkitRelativePath。 */
  function billReadDroppedEntry(entry, out, prefix) {
    return new Promise(resolve => {
      if (!entry) return resolve();
      if (entry.isFile) {
        entry.file(file => {
          try {
            Object.defineProperty(file, 'webkitRelativePath', {
              value: (prefix ? prefix + '/' : '') + file.name, configurable: true,
            });
          } catch (e) { /* ignore */ }
          out.push(file);
          resolve();
        }, () => resolve());
        return;
      }
      if (!entry.isDirectory) return resolve();
      const nextPrefix = prefix ? prefix + '/' + entry.name : entry.name;
      const reader = entry.createReader();
      // readEntries 每次最多返回 100 项，必须循环读到空数组为止
      const step = () => reader.readEntries(async batch => {
        if (!batch || !batch.length) { resolve(); return; }
        for (const child of batch) await billReadDroppedEntry(child, out, nextPrefix);
        step();
      }, () => resolve());
      step();
    });
  }
  async function billCollectDroppedFiles(dt) {
    const items = dt && dt.items ? Array.from(dt.items) : [];
    const entries = items
      .map(item => (item.kind === 'file' && item.webkitGetAsEntry ? item.webkitGetAsEntry() : null))
      .filter(Boolean);
    if (!entries.length) return { files: Array.from((dt && dt.files) || []), label: '' };
    const files = [];
    for (const entry of entries) await billReadDroppedEntry(entry, files, '');
    const folder = entries.length === 1 && entries[0].isDirectory ? entries[0].name : '';
    return { files, label: folder };
  }

  // 重命名只生成副本，源 File 的名称不会变；缓存命中后要恢复用户改过的显示名
  function billRestoreRenamedNames(records) {
    const map = billState.invoice.renamedNames || {};
    for (const rec of records || []) {
      const newName = rec.file && map[rec.file.name];
      if (newName) {
        rec.file_name = newName;
        rec.path = newName;
        rec.from_cache = false;
      }
    }
  }
  function billSetInvoiceFiles(files, label) {
    const inv = billState.invoice;
    if (inv.running || inv.merging) return;
    const source = Array.from(files || []).filter(f => BILL_SUPPORTED.test(f.name));
    inv.sourceFiles = source;
    let list = source;
    if (!inv.includeSub) {
      list = list.filter(f => !f.webkitRelativePath || f.webkitRelativePath.split('/').length <= 2);
    }
    list = list.slice().sort((a, b) => billNaturalCompare(a.webkitRelativePath || a.name, b.webkitRelativePath || b.name));
    inv.files = list;
    inv.folder = label || '所选文件';
    if (list.some(f => billExt(f.name) === '.pdf')) billPdfWarmWorkers();
    inv.records = list.map((file, order) => {
      const hit = billCacheGet(file);
      const rec = billEmptyRecord(file);
      const record = hit ? { ...rec, ...hit, file, path: file.name, file_name: file.name, from_cache: true } : rec;
      record._billOrder = order;
      return record;
    });
    billRestoreRenamedNames(inv.records);
    inv.preview = [];
    inv.filterText = '';
    inv.filterStatus = 'all';
    if (billQ('invoice-filter')) billQ('invoice-filter').value = '';
    if (billQ('invoice-status-filter')) billQ('invoice-status-filter').value = 'all';
    billQ('invoice-folder-path').textContent = `${inv.folder}（${list.length} 个文件）`;
    billClearSortNotice();
    billSetProgress('invoice', 0);
    billRenderInvoiceTable();
    billUpdateInvoiceSummary();
    billUpdateInvoiceControls();
    billRefreshPreview();
    billApplyInvoiceSort(true);
    const cached = inv.records.filter(r => r.from_cache).length;
    let text = `已扫描 ${list.length} 个文件`;
    if (cached) text += `，${cached} 个从缓存恢复`;
    if (list.length) text += '，请开始本地解析';
    billSetStatus('invoice', text);
    if (!list.length) billToast('没有找到支持的发票文件', 'warn');
    if (cached) billToast(`已从本地缓存恢复 ${cached} 张发票`, 'info', 4800);
  }
  function billInvoiceVisible(rec) {
    const inv = billState.invoice;
    const keyword = inv.filterText.trim().toLowerCase();
    if (keyword) {
      const haystack = [rec.file_name, rec.path, rec.invoice_number, rec.invoice_type, rec.buyer, rec.seller]
        .join(' ').toLowerCase();
      if (!haystack.includes(keyword)) return false;
    }
    const filter = inv.filterStatus || 'all';
    if (filter === 'success') return rec.status === '识别成功';
    if (filter === 'local') return ['本地解析', '号码已提取'].includes(rec.status);
    if (filter === 'failed') return !['识别成功', '本地解析', '号码已提取'].includes(rec.status);
    return true;
  }

  function billRenderInvoiceTable() {
    const inv = billState.invoice;
    const body = billQ('invoice-table-body');
    const mobile = billQ('invoice-mobile-list');
    const empty = billQ('invoice-empty');
    const tableWrap = body.closest('.bill-table-wrap');
    const hasRecords = inv.records.length > 0;
    const visible = inv.records.map((record, index) => ({ record, index })).filter(item => billInvoiceVisible(item.record));
    empty.hidden = hasRecords && visible.length > 0;
    if (tableWrap) tableWrap.hidden = visible.length === 0;
    empty.textContent = hasRecords
      ? '没有符合条件的发票。'
      : '选择文件夹后，这里会显示发票列表。';
    if (!hasRecords) {
      body.innerHTML = '';
      mobile.innerHTML = '';
      billUpdateInvoiceControls();
      return;
    }
    body.innerHTML = visible.map(({ record: rec, index: i }) => {
      const preview = inv.preview[i] || '—';
      const showAmount = ['识别成功', '本地解析'].includes(rec.status) && !!Number(rec.amount);
      const note = rec.error || (rec.from_qr ? '来自二维码解析' : (rec.from_filename ? '号码来自文件名' : ''));
      const badge = rec.from_cache ? '<span class="bill-cache-badge">缓存</span>' : '';
      const count = (rec.invoices || []).length;
      const number = count > 1 && rec.invoice_number ? `${rec.invoice_number} 等${count}张` : (rec.invoice_number || '—');
      return `<tr data-index="${i}" title="${escapeHtml(note)}">
        <td>${i + 1}</td>
        <td class="bill-ellipsis" title="${escapeHtml(rec.file_name)}">${escapeHtml(rec.file_name)}</td>
        <td class="bill-ellipsis bill-preview" title="${escapeHtml(preview)}">${escapeHtml(preview)}</td>
        <td class="bill-mono">${escapeHtml(number)}</td>
        <td>${escapeHtml(rec.invoice_date || '—')}</td>
        <td class="bill-num">${showAmount ? '¥' + billFormatAmount(rec.amount) : '—'}</td>
        <td><span class="bill-status ${billStatusInfo(rec.status)}">${escapeHtml(rec.status)}</span>${badge}</td>
        <td class="bill-actions-col"><button class="bill-row-detail-btn" type="button" data-detail="${i}" aria-label="查看第 ${i + 1} 个文件详情">详情</button></td>
      </tr>`;
    }).join('');
    mobile.innerHTML = visible.map(({ record: rec, index: i }) => {
      const preview = inv.preview[i] || '—';
      const amount = Number(rec.amount);
      const note = rec.error || '';
      return `<article class="bill-mobile-invoice-card" data-index="${i}">
        <div class="bill-mobile-invoice-head">
          <strong title="${escapeHtml(rec.file_name)}">${escapeHtml(rec.file_name)}</strong>
          <span class="bill-status ${billStatusInfo(rec.status)}">${escapeHtml(rec.status)}</span>
        </div>
        <div class="bill-mobile-invoice-name">新文件名：${escapeHtml(preview)}</div>
        <dl class="bill-mobile-invoice-fields">
          <div><dt>发票号码</dt><dd>${escapeHtml(rec.invoice_number || '—')}</dd></div>
          <div><dt>开票日期</dt><dd>${escapeHtml(rec.invoice_date || '—')}</dd></div>
          <div><dt>金额</dt><dd>${amount ? '¥' + billFormatAmount(amount) : '—'}</dd></div>
        </dl>
        ${note ? `<p class="bill-result-error">${escapeHtml(note)}</p>` : ''}
        <button class="bill-btn bill-btn-ghost bill-btn-sm" type="button" data-detail="${i}">查看详情</button>
      </article>`;
    }).join('');
    billUpdateInvoiceControls();
  }
  /* 批量解析时每完成一张就整表重绘，几百行时会把主线程占满。
     进度刷新按 150ms 合并；筛选、排序、结束等场景仍走完整重绘。 */
  let billInvoiceRenderTimer = 0;
  let billInvoiceRenderStamp = 0;
  function billRenderInvoiceTableSoon() {
    const wait = 150 - (Date.now() - billInvoiceRenderStamp);
    if (wait <= 0) {
      billInvoiceRenderStamp = Date.now();
      billRenderInvoiceTable();
      return;
    }
    if (billInvoiceRenderTimer) return;
    billInvoiceRenderTimer = setTimeout(() => {
      billInvoiceRenderTimer = 0;
      billInvoiceRenderStamp = Date.now();
      billRenderInvoiceTable();
    }, wait);
  }
  function billUpdateInvoiceSummary() {
    const records = billState.invoice.records;
    const success = records.filter(r => r.status === '识别成功');
    const cached = success.filter(r => r.from_cache).length;
    const local = records.filter(r => ['本地解析', '号码已提取'].includes(r.status)).length;
    // 旧票二维码金额是不含税，OCR 金额是价税合计；先统一到价税合计再相加
    const totalOf = r => {
      const a = Number(r.amount) || 0;
      if (r.amount_is_total === false) return Math.round((a + (Number(r.tax_amount) || 0)) * 100) / 100;
      return a;
    };
    const total = records.filter(r => r.status === '识别成功' || (r.status === '本地解析' && Number(r.amount)))
      .reduce((s, r) => s + totalOf(r), 0);
    billQ('invoice-summary').textContent = `文件 ${records.length} 个 · 已识别 ${success.length}`
      + (cached ? ` · 缓存 ${cached}` : '') + (local ? ` · 本地解析 ${local}` : '')
      + ` · 合计 ¥${billFormatAmount(total)}`;
  }
  function billUpdateInvoiceControls() {
    const inv = billState.invoice;
    const records = inv.records;
    const running = inv.running;
    const busy = inv.running || inv.merging;
    const has = records.length > 0;
    const cloudReady = billGlobalOcrAvailable() || billCloudAllowed();
    const hasPendingLocal = records.some(r => ['待识别', '识别失败', '号码已提取'].includes(r.status));
    const hasPendingCloud = records.some(r => r.status !== '识别成功');
    const dis = (id, value) => { const el = billQ(id); if (el) el.disabled = value; };
    const hide = (id, value) => { const el = billQ(id); if (el) el.hidden = value; };
    dis('invoice-pick-folder', busy);
    dis('invoice-pick-files', busy);
    dis('invoice-include-sub', busy);
    dis('invoice-rescan', busy || !inv.sourceFiles.length);
    dis('invoice-clear-cache', busy);
    dis('invoice-local-parse', busy || !has || !hasPendingLocal);
    dis('invoice-recognize', busy || !has || !hasPendingCloud || !cloudReady);
    hide('invoice-recognize', !cloudReady || !has);
    dis('invoice-stop', !running);
    hide('invoice-stop', !running);
    dis('invoice-merge', busy || !has);
    dis('invoice-export', busy || !has);
    ['invoice-sort-mode', 'invoice-prefix', 'invoice-start', 'invoice-digits',
      'invoice-name-template', 'invoice-reset-template', 'invoice-import-order', 'invoice-order-column',
      'invoice-filter', 'invoice-status-filter'].forEach(id => dis(id, busy || !has));
    dis('invoice-rename', busy || !has || !!inv.previewError);
    dis('invoice-custom-order', busy || !has || billQ('invoice-sort-mode').value !== 'custom');
    const output = billQ('invoice-output-panel');
    if (output) output.hidden = !has;
    billQ('invoice-template-fields').querySelectorAll('.bill-template-chip').forEach(b => { b.disabled = busy || !has; });
    const selectedChips = billQ('invoice-template-fields').querySelectorAll('.bill-selected-chip');
    selectedChips.forEach((chip, index) => {
      chip.draggable = !busy && has;
      chip.querySelectorAll('.bill-selected-x').forEach(button => { button.disabled = busy || !has; });
      chip.querySelectorAll('.bill-chip-move').forEach(button => {
        const direction = Number(button.dataset.move);
        button.disabled = busy || !has
          || (direction < 0 && index === 0)
          || (direction > 0 && index === selectedChips.length - 1);
      });
    });
  }
  function billTemplateInput() { return billQ('invoice-name-template'); }
  function billTemplateTokens() { return billTemplateInput().value.match(/\{[^{}]+\}/g) || []; }
  function billRenderTemplateFields() {
    const tokens = billTemplateTokens();
    const selectedSet = new Set(tokens);
    const running = billState.invoice.running;
    const labelOf = token => {
      const entry = BILL_TEMPLATE_FIELDS.find(f => f[0] === token);
      return entry ? entry[1] : token.slice(1, -1);
    };
    const selected = tokens.map((token, i) => `
      <span class="bill-selected-chip" draggable="${!running}" data-token="${escapeHtml(token)}" data-index="${i}" title="拖动调整顺序，点击移除">
        <span class="bill-drag-handle" aria-hidden="true">⋮⋮</span><span>${escapeHtml(labelOf(token))}</span>
        <button class="bill-chip-move" type="button" data-move="-1" data-index="${i}" draggable="false" aria-label="前移字段 ${escapeHtml(labelOf(token))}" title="前移" ${running || i === 0 ? 'disabled' : ''}>←</button>
        <button class="bill-chip-move" type="button" data-move="1" data-index="${i}" draggable="false" aria-label="后移字段 ${escapeHtml(labelOf(token))}" title="后移" ${running || i === tokens.length - 1 ? 'disabled' : ''}>→</button>
        <button class="bill-selected-x" type="button" data-remove="${i}" draggable="false" aria-label="移除字段 ${escapeHtml(labelOf(token))}" ${running ? 'disabled' : ''}>×</button></span>`).join('');
    const palette = BILL_TEMPLATE_FIELDS.filter(([field]) => !selectedSet.has(field))
      .map(([field, label]) => `<button class="bill-template-chip" type="button" data-field="${escapeHtml(field)}" ${running ? 'disabled' : ''}>${escapeHtml(label)}</button>`).join('');
    const divider = selected && palette ? '<span class="bill-field-divider"></span>' : '';
    billQ('invoice-template-fields').innerHTML = selected + divider + palette;
  }
  function billCleanTemplate(value) {
    return String(value || '').replace(/([_\- ])[_\- ]+/g, '$1').replace(/^[_\- ]+|[_\- ]+$/g, '');
  }
  function billToggleTemplateField(field) {
    const input = billTemplateInput();
    if (input.disabled) return;
    let value = input.value;
    if (value.includes(field)) value = billCleanTemplate(value.split(field).join(''));
    else value = !value || /[_\-.\s]$/.test(value) ? value + field : value + '_' + field;
    input.value = value;
    billRenderTemplateFields();
    billRefreshPreview();
  }
  function billRemoveTemplateFieldAt(index) {
    if (billState.invoice.running) return;
    const input = billTemplateInput();
    const parts = input.value.split(/(\{[^{}]+\})/);
    const indices = [];
    parts.forEach((part, i) => { if (/^\{[^{}]+\}$/.test(part)) indices.push(i); });
    if (index < 0 || index >= indices.length) return;
    parts.splice(indices[index], 1);
    input.value = billCleanTemplate(parts.join(''));
    billRenderTemplateFields();
    billRefreshPreview();
  }
  function billReorderTemplateField(from, to) {
    if (billState.invoice.running || from === to) return;
    const input = billTemplateInput();
    const parts = input.value.split(/(\{[^{}]+\})/);
    const indices = [];
    parts.forEach((part, i) => { if (/^\{[^{}]+\}$/.test(part)) indices.push(i); });
    if (from >= indices.length || to >= indices.length || from < 0 || to < 0) return;
    const tokens = indices.map(i => parts[i]);
    const [moved] = tokens.splice(from, 1);
    tokens.splice(to, 0, moved);
    indices.forEach((partIndex, i) => { parts[partIndex] = tokens[i]; });
    input.value = parts.join('');
    billRenderTemplateFields();
    billRefreshPreview();
    requestAnimationFrame(() => {
      const chip = billQ('invoice-template-fields').querySelector(`.bill-selected-chip[data-index="${to}"]`);
      if (!chip) return;
      const direction = from < to ? -1 : 1;
      const target = chip.querySelector(`[data-move="${direction}"]`) || chip.querySelector('[data-move]:not([disabled])');
      if (target) target.focus();
    });
  }
  function billResetTemplate() {
    billTemplateInput().value = '{前缀}_{序号}';
    billRenderTemplateFields();
    billRefreshPreview();
  }
  function billUpdateNamePreview() {
    const el = billQ('invoice-name-preview');
    const inv = billState.invoice;
    if (inv.previewError) { el.textContent = inv.previewError; el.classList.add('error'); return; }
    el.classList.remove('error');
    el.textContent = inv.records.length ? (inv.preview[0] || '—') : '扫描发票后显示';
  }
  function billRefreshPreview() {
    const inv = billState.invoice;
    if (!inv.records.length) { inv.preview = []; inv.previewError = ''; billUpdateNamePreview(); return; }
    try {
      const plan = billBuildRenamePlan(inv.records, {
        prefix: billQ('invoice-prefix').value, start: billQ('invoice-start').value,
        digits: billQ('invoice-digits').value, template: billQ('invoice-name-template').value,
      });
      inv.preview = plan.map(p => p.new_name);
      inv.previewError = '';
    } catch (e) {
      inv.preview = [];
      inv.previewError = e.message || '命名模板无效';
    }
    billRenderInvoiceTable();
    billUpdateNamePreview();
  }
  function billScheduleInvoicePreview() {
    clearTimeout(billPreviewTimer);
    billPreviewTimer = setTimeout(billRefreshPreview, 240);
  }
  function billOnSortModeChange() {
    billQ('invoice-custom-order').disabled = billState.invoice.running || billQ('invoice-sort-mode').value !== 'custom';
  }
  function billClearSortNotice() {
    billQ('invoice-sort-notice').hidden = true;
    billState.invoice.sortNotice = { missing: [], unmatched: [], failed: [], matched: 0, total: 0 };
  }
  function billShowSortNotice(stats) {
    const inv = billState.invoice;
    const parts = [`共 ${stats.total} 张，按指定号码匹配 ${stats.matched} 张`];
    if (stats.missing.length) parts.push(`清单中 ${stats.missing.length} 个号码未找到对应发票`);
    if (stats.unmatched.length) parts.push(`${stats.unmatched.length} 张发票不在清单中`);
    if (stats.failed.length) parts.push(`${stats.failed.length} 张未识别`);
    if (!stats.missing.length && !stats.unmatched.length && !stats.failed.length) parts.push('全部发票均已匹配');
    billQ('invoice-sort-notice-text').textContent = parts.join('；') + '。';
    billQ('invoice-sort-notice-detail').hidden = !(stats.missing.length || stats.unmatched.length || stats.failed.length);
    const notice = billQ('invoice-sort-notice');
    notice.className = 'bill-sort-notice ' + ((stats.missing.length || stats.unmatched.length || stats.failed.length) ? 'warn' : 'success');
    notice.hidden = false;
    inv.sortNotice = { missing: stats.missing, unmatched: stats.unmatched, failed: stats.failed, matched: stats.matched, total: stats.total };
  }
  function billShowSortNoticeDetail() {
    const d = billState.invoice.sortNotice;
    const section = (title, items) => items.length
      ? `<h4 class="bill-detail-section-title">${escapeHtml(title)}（${items.length}）</h4><div class="bill-notice-list">${items.map(x => `<span>${escapeHtml(x)}</span>`).join('')}</div>` : '';
    let html = `<div class="bill-detail-meta"><span>共 <strong>${d.total}</strong> 张</span><span>匹配 <strong>${d.matched}</strong> 张</span>
      <span>清单缺失 <strong>${d.missing.length}</strong> 个</span><span>清单外 <strong>${d.unmatched.length}</strong> 张</span>
      <span>未识别 <strong>${d.failed.length}</strong> 张</span></div>`;
    html += section('未匹配的 Excel 号码', d.missing) + section('不在清单中的发票', d.unmatched) + section('未识别文件', d.failed);
    if (!d.missing.length && !d.unmatched.length && !d.failed.length) html += '<div class="bill-empty-state">全部发票均已匹配</div>';
    billQ('detail-title').textContent = '排序核对';
    billQ('detail-body').innerHTML = html;
    billModalReturnFocus = document.activeElement;
    billQ('modal-detail').hidden = false;
    billSetModalBackgroundInert(true);
    const close = billQ('detail-close');
    if (close) close.focus();
  }
  function billApplyInvoiceSort(auto) {
    const inv = billState.invoice;
    if (inv.running || !inv.records.length) {
      if (!auto && !inv.records.length) billToast('请先选择文件夹并扫描发票', 'warn');
      return;
    }
    const mode = billQ('invoice-sort-mode').value;
    const custom = billQ('invoice-custom-order').value;
    if (mode === 'custom' && !custom.trim()) { billClearSortNotice(); return; }
    const ordered = billSortRecords(inv.records, mode, custom);
    const stats = billSortStats(inv.records, ordered, mode, custom);
    inv.records = ordered;
    if (mode === 'custom' && custom.trim()) billShowSortNotice(stats);
    else billClearSortNotice();
    billRefreshPreview();
    billUpdateInvoiceSummary();
    if (!auto) billSetStatus('invoice', `已应用排序：${(BILL_SORT_MODES.find(m => m[0] === mode) || ['', mode])[1]}`);
  }
  function billScheduleAutoSort(delay) {
    if (billState.invoice.running) return;
    clearTimeout(billSortTimer);
    billSortTimer = setTimeout(() => billApplyInvoiceSort(true), Math.max(0, delay || 400));
  }
  function billOrderCandidateLabel(c, sheets) {
    const sheet = sheets.length > 1 ? c.sheet + ' · ' : '';
    return `${sheet}${c.header}（${c.count} 个，${c.length} 位）`;
  }
  async function billAppImportOrder(file) {
    if (!file) return;
    const inv = billState.invoice;
    try {
      const imported = await billImportOrderFile(file, billPreferredLength(inv.records));
      inv.order = {
        file, file_name: file.name, sheets: imported.sheets,
        candidates: imported.candidates, selected: imported.selected,
      };
      const select = billQ('invoice-order-column');
      select.innerHTML = imported.candidates.map((c, i) =>
        `<option value="${i}">${escapeHtml(billOrderCandidateLabel(c, imported.sheets))}</option>`).join('');
      if (imported.selected) {
        const idx = imported.candidates.indexOf(imported.selected);
        select.value = String(Math.max(0, idx));
      }
      select.hidden = imported.candidates.length <= 1;
      if (imported.numbers.length) {
        billQ('invoice-custom-order').value = imported.numbers.join('\n');
        billQ('invoice-sort-mode').value = 'custom';
        billOnSortModeChange();
        billQ('invoice-order-source').textContent = `${file.name} · ${imported.selected.header} · ${imported.numbers.length} 个号码`;
        billApplyInvoiceSort(true);
        billToast(`已从 ${file.name} 读取 ${imported.numbers.length} 个发票号码`, 'success', 4800);
      } else {
        billQ('invoice-order-source').textContent = `${file.name}：请选择发票号码所在列`;
        billToast('未在 Excel 中找到发票号码列，请选择候选列', 'warn');
      }
    } catch (e) {
      billToast(e.message || '读取 Excel 失败', 'error', 6000);
    }
  }
  async function billImportOrderFile(file, preferredLength) {
    const sheets = await billReadOrderSheets(file);
    const scan = billScanOrderCandidates(sheets, preferredLength);
    const selected = scan.suggested >= 0 ? scan.candidates[scan.suggested] : null;
    return {
      file_name: file.name, sheets: sheets.map(s => s.name), candidates: scan.candidates,
      selected, numbers: selected ? billReadOrderNumbers(sheets, selected) : [],
      rawSheets: sheets,
    };
  }
  async function billOnOrderColumnChange() {
    const inv = billState.invoice;
    const idx = Number(billQ('invoice-order-column').value);
    const candidate = inv.order.candidates[idx];
    if (!candidate || !inv.order.file) return;
    const sheets = await billReadOrderSheets(inv.order.file);
    const numbers = billReadOrderNumbers(sheets, candidate);
    inv.order.selected = candidate;
    billQ('invoice-custom-order').value = numbers.join('\n');
    billQ('invoice-order-source').textContent = `${inv.order.file_name} · ${candidate.sheet} · ${candidate.header} · ${numbers.length} 个号码`;
    billApplyInvoiceSort(true);
    billToast(numbers.length ? `已读取 ${numbers.length} 个号码` : '该列没有读取到发票号码', numbers.length ? 'success' : 'warn');
  }
  /* 「信息识别」与「发票标注凭证号」两个 Tab 是同一条本地识别链路：
     billBuildRecord 负责单文件解析，批量调度、进度、停止与收尾此前各写一份。
     这里统一成同一驱动，差异（云端/导入、成功口径、附加字段、界面文案）由 opts 注入。 */
  async function billParseRecordBatch(opts) {
    const state = opts.state;
    const pending = opts.pending;
    const total = pending.length;
    state.running = true;
    state.cancel = false;
    if (opts.onBegin) opts.onBegin();
    billSetProgress(opts.prefix, 0);
    let started = 0;
    let processed = 0;
    let success = 0;
    await billRunPool(pending, Math.max(1, opts.limit || CONFIG.billParseConcurrency), async ({ r, i }, index) => {
      if (state.cancel) return;
      started++;
      state.records[i].status = opts.cloud ? '识别中' : '本地解析中';
      state.records[i].error = '';
      opts.refreshSoon();
      const methodText = billRecognizeMethodText({ cloud: !!opts.cloudApi, useQr: billFileNeedsQr(r.file_name) });
      billSetStatus(opts.prefix, `${methodText} · 正在${opts.verb} ${started}/${total}：${r.file_name}`);
      // 让出一次任务队列，先把「解析中」状态画出来，否则并发会把界面顶住。
      await new Promise(resolve => setTimeout(resolve, 0));
      if (state.cancel) return;
      let rec;
      try {
        rec = await billBuildRecord(r.file, opts.buildOptions(r, index, i));
      } catch (e) {
        rec = billEmptyRecord(r.file);
        rec.status = '识别失败';
        rec.error = '解析失败：' + (e && e.message ? e.message : e);
      }
      if (opts.afterBuild) opts.afterBuild(rec, r);
      state.records[i] = rec;
      processed++;
      if (opts.isSuccess(rec)) success++;
      opts.refreshSoon();
      opts.refreshSummary();
      billSetProgress(opts.prefix, processed / total);
    }, () => state.cancel);
    const stopped = state.cancel;
    state.running = false;
    state.cancel = false;
    if (stopped) {
      state.records.forEach(record => {
        if (record.status === '识别中' || record.status === '本地解析中') {
          record.status = '待识别';
          record.error = opts.stoppedError;
        }
      });
    }
    if (opts.onFinish) opts.onFinish(stopped);
    billSetProgress(opts.prefix, stopped && total ? processed / total : 1);
    if (stopped) {
      const bar = billQ(opts.prefix + '-progress');
      if (bar) bar.classList.remove('is-done');
    }
    opts.setStatus(stopped, success, total);
    if (!stopped) billToast(opts.toast(success, total), 'success', 4800);
  }
  async function billStartInvoiceParse(cloud) {
    const inv = billState.invoice;
    if (inv.running || inv.merging || !inv.records.length) return;
    const ocrList = billOcrList(billActiveOcrText());
    const useCloudApi = cloud && !ocrList.length && billCloudAllowed();
    if (cloud && !ocrList.length && !useCloudApi) {
      billToast(billState.recognizeMode === 'local'
        ? '当前为「仅本地」模式，已使用本机识别结果。'
        : '未配置云端密钥，已使用本机识别结果。', 'warn', 6000);
    }
    const ocrForAllRecords = cloud && ocrList.length === inv.records.length;
    const pending = inv.records.map((r, i) => ({ r, i }))
      .filter(({ r }) => ocrForAllRecords
        || (cloud ? r.status !== '识别成功' : ['待识别', '识别失败', '号码已提取'].includes(r.status)));
    if (!pending.length) { billToast('没有需要解析的文件', 'info'); return; }
    await billParseRecordBatch({
      state: inv,
      prefix: 'invoice',
      pending,
      verb: '解析',
      cloud,
      cloudApi: useCloudApi,
      // 云端接口按 4 次/秒限流，并发只会互相排队并加重限频退避，因此保持串行；
      // 本机解析走并发，让 PDF.js 的 worker 解析与主线程的画布渲染、二维码解码重叠。
      limit: useCloudApi ? 1 : CONFIG.billParseConcurrency,
      onBegin() {
        inv.filterStatus = 'all';
        inv.filterText = '';
        if (billQ('invoice-status-filter')) billQ('invoice-status-filter').value = 'all';
        if (billQ('invoice-filter')) billQ('invoice-filter').value = '';
        clearTimeout(billSortTimer);
        billClearSortNotice();
        billUpdateInvoiceControls();
      },
      buildOptions: (r, index, i) => ({
        useQr: true, useCache: true,
        // OCR JSON 若覆盖全部文件，按当前记录下标取（含已缓存成功的记录也必须按原下标对应）；
        // 若只给本次待识别文件，则按待处理队列下标取（与原串行版本的游标一致）。
        ocrData: cloud ? (ocrForAllRecords ? ocrList[Number.isInteger(r._billOrder) ? r._billOrder : i] : ocrList[index]) : null,
        cloudConfig: useCloudApi ? billState.config : null,
      }),
      afterBuild(rec, r) {
        billRestoreRenamedNames([rec]);
        if (Number.isInteger(r._billOrder)) rec._billOrder = r._billOrder;
      },
      isSuccess: rec => rec.status === '识别成功' || rec.status === '本地解析',
      refreshSoon: billRenderInvoiceTableSoon,
      refreshSummary: billUpdateInvoiceSummary,
      onFinish() {
        billRefreshPreview();
        billUpdateInvoiceSummary();
        billUpdateInvoiceControls();
        billApplyInvoiceSort(true);
        billRenderInvoiceTable();
      },
      setStatus(stopped, success, total) {
        billSetStatus('invoice', stopped
          ? `已停止，已处理 ${success}/${total}`
          : `${useCloudApi ? '云端识别' : (cloud && ocrList.length ? '导入解析' : '本地解析')}完成：成功 ${success}/${total}`);
      },
      toast: (success, total) => `解析完成：${success}/${total} 张`,
      stoppedError: '任务已停止，尚未解析',
    });
  }
  function billStopInvoiceParse() {
    if (!billState.invoice.running) return;
    billState.invoice.cancel = true;
    billQ('invoice-stop').disabled = true;
    billSetStatus('invoice', '正在停止…');
  }
  async function billClearInvoiceCache() {
    if (billState.invoice.running || billState.invoice.merging) return;
    const ok = await billConfirmAction('清空识别缓存', '清空识别缓存？下次扫描将重新解析。');
    if (!ok) return;
    billCacheClear();
    billToast('识别缓存已清空', 'success');
  }
  async function billRenameInvoices() {
    const inv = billState.invoice;
    if (inv.running || inv.merging || !inv.records.length) return;
    billRefreshPreview();
    if (inv.previewError) { billToast(inv.previewError, 'error', 6500); return; }
    const plan = billBuildRenamePlan(inv.records, {
      prefix: billQ('invoice-prefix').value, start: billQ('invoice-start').value,
      digits: billQ('invoice-digits').value, template: billQ('invoice-name-template').value,
    });
    const changed = plan.filter(p => p.new_name !== p.old_name).length;
    if (!changed) { billToast('当前文件名已符合命名规则', 'info'); return; }
    inv.merging = true;
    billUpdateInvoiceControls();
    try {
      const lines = plan.slice(0, 8).map(p => `${p.old_name}  →  ${p.new_name}`).join('\n');
      const more = plan.length > 8 ? `\n…… 共 ${plan.length} 个文件` : '';
      const ok = await billConfirmAction('确认重命名',
        `将重命名 ${changed} 个文件：\n\n${lines}${more}\n\n结果以 ZIP 下载。`);
      if (!ok) return;
      const report = ['发票重命名报告', `模板：${billQ('invoice-name-template').value}`,
        `文件数：${plan.length}`, '', '请解压 ZIP 使用重命名副本。', '']
        .concat(plan.map(p => `${p.old_name} → ${p.new_name}`)).join('\r\n');
      const zip = await billRenamedZip(plan, report);
      triggerDownload(zip, '发票重命名副本.zip');
      plan.forEach(p => {
        p.record.file_name = p.new_name;
        p.record.path = p.new_name;
        p.record.from_cache = false;
        // 源 File 名称不变，缓存按原名命中；记住映射以便再次解析时恢复显示名
        if (p.record.file && p.record.file.name) inv.renamedNames[p.record.file.name] = p.new_name;
      });
      billRefreshPreview();
      billToast(`已生成 ${changed} 个重命名副本（ZIP 下载）`, 'success', 5200);
    } catch (e) {
      billToast('生成重命名副本失败：' + (e.message || '未知错误'), 'error', 6000);
    } finally {
      inv.merging = false;
      billUpdateInvoiceControls();
    }
  }
  async function billMergeInvoices() {
    const inv = billState.invoice;
    if (inv.running || inv.merging) return;
    if (!inv.records.length) { billToast('没有可合并的发票文件', 'warn'); return; }
    inv.merging = true;
    billUpdateInvoiceControls();
    billSetStatus('invoice', '正在按当前顺序合成 PDF…');
    billSetProgress('invoice', 0);
    try {
      const out = await billMergeRecordsToPdf(inv.records, (i, n, name) => {
        billSetStatus('invoice', `正在合成 ${i + 1}/${n}：${name}`);
        billSetProgress('invoice', (i + 1) / n);
      });
      triggerDownload(out.blob, '发票合并.pdf');
      billSetProgress('invoice', 1);
      billSetStatus('invoice', `合成完成：${out.merged.length} 个文件${out.skipped.length ? `，跳过 ${out.skipped.length} 个` : ''}`);
      billToast(`已按当前顺序合成 ${out.merged.length} 个文件`, 'success', 5600);
      if (out.skipped.length) {
        billToast(`跳过 ${out.skipped.length} 个：${out.skipped.slice(0, 3).map(([n, r]) => `${n}（${r}）`).join('；')}`, 'warn', 7000);
      }
    } catch (e) {
      billSetStatus('invoice', '合成失败：' + (e.message || '未知错误'));
      billToast(e.message || '合成失败', 'error', 6000);
    } finally {
      inv.merging = false;
      billUpdateInvoiceControls();
    }
  }
  async function billExportInvoices() {
    const inv = billState.invoice;
    if (inv.running || inv.merging) return;
    if (!inv.records.length) { billToast('没有可导出的发票记录', 'warn'); return; }
    const blob = await billRecordsToXlsx(inv.records);
    triggerDownload(blob, '发票信息.xlsx');
    billToast(`已导出 ${inv.records.length} 个文件记录`, 'success');
  }

  /* ------------------------------------------------ 发票：标注凭证号 */
  // 号码与凭证号的匹配沿用信息识别页的 billBuildRecord（二维码 + PDF 文本层 + 文件名兜底）
  function billVoucherLookup(number) {
    const key = billVoucherInvoiceKey(number);
    return key ? (billState.voucher.excel.map[key] || '') : '';
  }
  function billVoucherStatusOf(rec) {
    if (rec.stamped && rec.voucher) return { text: '已标注', cls: 'bill-status-success' };
    if (rec.status === '识别中' || rec.status === '本地解析中') return { text: '识别中', cls: 'bill-status-running' };
    if (rec.invoice_number && rec.voucher) return { text: '已匹配', cls: 'bill-status-success' };
    if (rec.invoice_number) return { text: '无凭证号', cls: 'bill-status-local' };
    if (rec.status === '识别失败') return { text: '识别失败', cls: 'bill-status-failed' };
    return { text: '待识别', cls: 'bill-status-pending' };
  }
  function billRenderVoucherTable() {
    const v = billState.voucher;
    const body = billQ('voucher-table-body');
    const empty = billQ('voucher-empty');
    if (!body || !empty) return;
    const wrap = body.closest('.bill-table-wrap');
    const has = v.records.length > 0;
    if (wrap) wrap.hidden = !has;
    empty.hidden = has;
    empty.textContent = '选择文件夹后，这里会显示发票与凭证号的匹配结果';
    if (!has) { body.innerHTML = ''; billUpdateVoucherControls(); return; }
    body.innerHTML = v.records.map((rec, i) => {
      const state = billVoucherStatusOf(rec);
      return `<tr data-index="${i}">
        <td>${i + 1}</td>
        <td class="bill-ellipsis" title="${escapeHtml(rec.file_name)}">${escapeHtml(rec.file_name)}</td>
        <td class="bill-mono">${escapeHtml(rec.invoice_number || '—')}</td>
        <td class="bill-mono">${rec.voucher ? `<strong>${escapeHtml(rec.voucher)}</strong>` : '—'}</td>
        <td><span class="bill-status ${state.cls}">${escapeHtml(state.text)}</span></td>
      </tr>`;
    }).join('');
    billUpdateVoucherControls();
  }
  /* 与发票表格同理：批量识别号码时按 150ms 合并进度重绘，避免逐行刷爆主线程。 */
  let billVoucherRenderTimer = 0;
  let billVoucherRenderStamp = 0;
  function billRenderVoucherTableSoon() {
    const wait = 150 - (Date.now() - billVoucherRenderStamp);
    if (wait <= 0) {
      billVoucherRenderStamp = Date.now();
      billRenderVoucherTable();
      return;
    }
    if (billVoucherRenderTimer) return;
    billVoucherRenderTimer = setTimeout(() => {
      billVoucherRenderTimer = 0;
      billVoucherRenderStamp = Date.now();
      billRenderVoucherTable();
    }, wait);
  }
  function billUpdateVoucherSummary() {
    const v = billState.voucher;
    const recognized = v.records.filter(r => r.invoice_number).length;
    const matched = v.records.filter(r => r.voucher).length;
    const el = billQ('voucher-summary');
    if (!el) return;
    el.textContent = `文件 ${v.records.length} 个 · 已识别 ${recognized} · 已匹配凭证号 ${matched}`
      + (v.excel.name ? ` · 序时簿 ${v.excel.count} 条` : '');
  }
  function billUpdateVoucherControls() {
    const v = billState.voucher;
    const busy = v.running || v.stamping;
    const has = v.records.length > 0;
    const matched = v.records.filter(r => r.voucher && r.invoice_number).length;
    const dis = (id, value) => { const el = billQ(id); if (el) el.disabled = value; };
    const hide = (id, value) => { const el = billQ(id); if (el) el.hidden = value; };
    dis('voucher-pick-folder', busy);
    dis('voucher-pick-files', busy);
    dis('voucher-include-sub', busy);
    dis('voucher-rescan', busy || !v.sourceFiles.length);
    dis('voucher-pick-excel', busy);
    dis('voucher-parse', busy || !has);
    dis('voucher-stamp', busy || !matched);
    dis('voucher-clear', busy || (!has && !v.excel.name));
    dis('voucher-stop', !busy);
    hide('voucher-stop', !busy);
  }
  function billSetVoucherFiles(files, label) {
    const v = billState.voucher;
    if (v.running || v.stamping) return;
    const source = Array.from(files || []).filter(f => BILL_SUPPORTED.test(f.name));
    v.sourceFiles = source;
    let list = source;
    if (!v.includeSub) {
      list = list.filter(f => !f.webkitRelativePath || f.webkitRelativePath.split('/').length <= 2);
    }
    list = list.slice().sort((a, b) => billNaturalCompare(a.webkitRelativePath || a.name, b.webkitRelativePath || b.name));
    v.files = list;
    v.folder = label || '所选文件';
    if (list.some(f => billExt(f.name) === '.pdf')) billPdfWarmWorkers();
    v.records = list.map(file => {
      const hit = billCacheGet(file);
      const record = hit
        ? { ...billEmptyRecord(file), ...hit, file, path: file.name, file_name: file.name, from_cache: true }
        : billEmptyRecord(file);
      record.voucher = billVoucherLookup(record.invoice_number);
      return record;
    });
    billQ('voucher-folder-path').textContent = `${v.folder}（${list.length} 个文件）`;
    billSetProgress('voucher', 0);
    billRenderVoucherTable();
    billUpdateVoucherSummary();
    billUpdateVoucherControls();
    const cached = v.records.filter(r => r.from_cache).length;
    let text = `已扫描 ${list.length} 个文件`;
    if (cached) text += `，${cached} 个从缓存恢复`;
    if (list.length) text += '，请开始识别号码';
    billSetStatus('voucher', text);
    if (!list.length) billToast('没有找到支持的发票文件', 'warn');
  }
  async function billStartVoucherParse() {
    const v = billState.voucher;
    if (v.running || v.stamping || !v.records.length) return;
    const pending = v.records.map((r, i) => ({ r, i }))
      .filter(({ r }) => ['待识别', '识别失败', '号码已提取'].includes(r.status));
    if (!pending.length) { billToast('没有需要识别的发票', 'info'); return; }
    await billParseRecordBatch({
      state: v,
      prefix: 'voucher',
      pending,
      verb: '识别',
      cloud: false,
      cloudApi: false,
      limit: CONFIG.billParseConcurrency,
      onBegin() { billUpdateVoucherControls(); },
      // 凭证号识别只在本机跑（点击按钮即「从本机文件提取」），不会上传
      buildOptions: () => ({ useQr: true, useCache: true }),
      afterBuild: rec => { rec.voucher = billVoucherLookup(rec.invoice_number); },
      isSuccess: rec => !!rec.invoice_number,
      refreshSoon: billRenderVoucherTableSoon,
      refreshSummary: billUpdateVoucherSummary,
      onFinish() {
        billRenderVoucherTable();
        billUpdateVoucherSummary();
        billUpdateVoucherControls();
      },
      setStatus(stopped, success, total) {
        billSetStatus('voucher', stopped
          ? `已停止，已识别 ${success}/${total}`
          : `识别完成：取得号码 ${success}/${total}`);
      },
      toast: (success, total) => `识别完成：${success}/${total} 张`,
      stoppedError: '任务已停止，尚未识别',
    });
  }
  function billStopVoucher() {
    const v = billState.voucher;
    if (!v.running && !v.stamping) return;
    v.cancel = true;
    const btn = billQ('voucher-stop');
    if (btn) btn.disabled = true;
    billSetStatus('voucher', '正在停止…');
  }
  async function billImportVoucherExcel(file) {
    const v = billState.voucher;
    if (!file || v.running || v.stamping) return false;
    try {
      const sheets = await billReadVoucherSheets(file);
      const built = billVoucherMapFromSheets(sheets);
      if (!built.count) throw new Error('未在 A 列（发票号码）与 T 列（凭证字号）找到有效数据');
      v.excel = {
        name: file.name, map: built.map, count: built.count, duplicates: built.duplicates,
      };
      billQ('voucher-excel-path').textContent = `${file.name}（${built.count} 张发票的凭证号）`;
      v.records.forEach(rec => {
        rec.voucher = billVoucherLookup(rec.invoice_number);
        rec.stamped = false;
      });
      billRenderVoucherTable();
      billUpdateVoucherSummary();
      billUpdateVoucherControls();
      const matched = v.records.filter(r => r.voucher).length;
      billToast(`已导入 ${built.count} 条凭证号`
        + (v.records.length ? `，匹配 ${matched}/${v.records.length} 张发票` : '')
        + (built.duplicates ? `；${built.duplicates} 行凭证号冲突已跳过` : ''), 'success', 6000);
      return true;
    } catch (e) {
      billToast('序时簿导入失败：' + (e && e.message ? e.message : e), 'error', 7000);
      return false;
    }
  }
  async function billStampVouchers() {
    const v = billState.voucher;
    if (v.running || v.stamping || !v.records.length) return;
    const targets = v.records.filter(r => r.voucher && r.invoice_number);
    if (!targets.length) {
      billToast('没有匹配到凭证号的发票，请先导入序时簿 Excel', 'warn', 6000);
      return;
    }
    v.stamping = true;
    v.cancel = false;
    billUpdateVoucherControls();
    billSetProgress('voucher', 0);
    const entries = [];
    const skipped = [];
    let stamped = 0;
    try {
      for (let i = 0; i < targets.length; i++) {
        if (v.cancel) break;
        const rec = targets[i];
        billSetStatus('voucher', `正在标注 ${i + 1}/${targets.length}：${rec.file_name}`);
        const ext = billFileExt(rec.file_name);
        let ok = false;
        try {
          if (ext === 'PDF') {
            entries.push({ name: rec.file.name, blob: await billStampVoucherPdf(rec.file, rec.voucher) });
            ok = true;
          } else if (['PNG', 'JPG', 'JPEG', 'BMP', 'GIF', 'WEBP', 'TIF', 'TIFF'].includes(ext)) {
            entries.push({ name: baseName(rec.file.name) + '.png', blob: await billStampVoucherImage(rec.file, rec.voucher) });
            ok = true;
          } else {
            skipped.push([rec.file_name, ext === 'OFD' ? 'OFD 暂不支持标注' : '不支持的格式']);
          }
        } catch (e) {
          skipped.push([rec.file_name, e && e.message ? e.message : String(e)]);
        }
        if (ok) { rec.stamped = true; stamped++; }
        billSetProgress('voucher', (i + 1) / targets.length);
        billRenderVoucherTable();
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      if (!entries.length) throw new Error('没有生成任何标注文件');
      const report = [
        '发票凭证号标注说明',
        '',
        `生成时间：${new Date().toLocaleString('zh-CN')}`,
        `序时簿：${v.excel.name || '未导入'}`,
        `已标注：${entries.length} 个文件`,
        skipped.length ? `跳过：${skipped.length} 个文件` : '',
        '',
        '标注内容：每张发票首页右上角的凭证号（序时簿 A 列发票号码 → T 列凭证字号）。',
      ];
      if (skipped.length) report.push('', '跳过明细：', ...skipped.map(([name, reason]) => `${name}：${reason}`));
      entries.unshift({ name: '00_标注说明.txt', blob: billSummaryText(report) });
      const zip = await billZipFiles(entries);
      triggerDownload(zip, `发票凭证号标注_${entries.length - 1}张.zip`);
      billSetProgress('voucher', 1);
      billSetStatus('voucher', v.cancel
        ? `已停止，已标注 ${entries.length - 1} 张`
        : `标注完成：${entries.length - 1} 张${skipped.length ? `，跳过 ${skipped.length} 张` : ''}`);
      if (v.cancel) billToast(`已停止，已下载 ${entries.length - 1} 张标注结果`, 'warn', 6000);
      else billToast(`已标注 ${entries.length - 1} 张发票的凭证号`, 'success', 5200);
      if (skipped.length) {
        billToast(`跳过 ${skipped.length} 个：${skipped.slice(0, 3).map(([n, r]) => `${n}（${r}）`).join('；')}`, 'warn', 7000);
      }
    } catch (e) {
      billSetStatus('voucher', '标注失败：' + (e.message || '未知错误'));
      billToast(e.message || '标注失败', 'error', 6000);
    } finally {
      v.stamping = false;
      v.cancel = false;
      billRenderVoucherTable();
      billUpdateVoucherSummary();
      billUpdateVoucherControls();
    }
  }
  async function billClearVouchers() {
    const v = billState.voucher;
    if (v.running || v.stamping) return;
    if (!v.records.length && !v.excel.name) return;
    const ok = await billConfirmAction('清空凭证号标注', '清空已选发票、识别结果与导入的序时簿？');
    if (!ok) return;
    v.folder = '';
    v.files = [];
    v.sourceFiles = [];
    v.records = [];
    v.excel = { name: '', map: {}, count: 0, duplicates: 0 };
    billQ('voucher-folder-path').textContent = '尚未选择发票文件夹';
    billQ('voucher-excel-path').textContent = '尚未导入序时簿（读取 A 列发票号码、T 列凭证字号）';
    billSetProgress('voucher', 0);
    billSetStatus('voucher', '请选择发票文件夹');
    billRenderVoucherTable();
    billUpdateVoucherSummary();
    billUpdateVoucherControls();
    billToast('已清空凭证号标注数据', 'success');
  }
  function billShowInvoiceDetail(index) {
    const rec = billState.invoice.records[index];
    if (!rec) return;
    let html = `<div class="bill-detail-meta"><span>状态：<strong>${escapeHtml(rec.status)}</strong></span>
      <span>类型：<strong>${escapeHtml(rec.invoice_type || '-')}</strong></span>
      <span>发票号码：<strong>${escapeHtml(rec.invoice_number || '-')}</strong></span>
      <span>开票日期：<strong>${escapeHtml(rec.invoice_date || '-')}</strong></span>
      <span>金额：<strong>¥${billFormatAmount(rec.amount)}</strong></span>
      <span>购买方：<strong>${escapeHtml(rec.buyer || '-')}</strong></span>
      <span>销售方：<strong>${escapeHtml(rec.seller || '-')}</strong></span>
      <span>页数：<strong>${rec.page_count || '-'}</strong></span></div>`;
    if (rec.error) html += `<p class="bill-result-error">${escapeHtml(rec.error)}</p>`;
    const invoices = rec.invoices || [];
    if (!invoices.length) {
      const rows = billRecordItems(rec).map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`).join('');
      html += `<h4 class="bill-detail-section-title">本地解析字段</h4><table class="bill-detail-table"><tbody>${rows || '<tr><td>提示</td><td>暂无解析结果</td></tr>'}</tbody></table>`;
    } else {
      invoices.forEach((invoice, i) => {
        const page = invoice.page ? `（第 ${escapeHtml(String(invoice.page))} 页）` : '';
        const rows = (invoice.items || []).map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`).join('');
        html += `<h4 class="bill-detail-section-title">发票 ${i + 1} · ${escapeHtml(invoice.type || '未知类型')}${page}</h4>
          <table class="bill-detail-table"><tbody>${rows || '<tr><td>提示</td><td>没有可显示的字段</td></tr>'}</tbody></table>`;
      });
    }
    billQ('detail-title').textContent = `识别详情 · ${rec.file_name}`;
    billQ('detail-body').innerHTML = html;
    billModalReturnFocus = document.activeElement;
    billQ('modal-detail').hidden = false;
    billSetModalBackgroundInert(true);
    const close = billQ('detail-close');
    if (close) close.focus();
  }

  /* ----------------------------------------------------------------- 弹窗 */
  function billSetModalBackgroundInert(active) {
    // 票据页面已并入工具箱，弹窗打开时顶栏也要一并 inert，避免焦点跑到背景。
    const nodes = [document.querySelector('.app-header'), document.querySelector('.bill-sidebar'), document.querySelector('.bill-main')].filter(Boolean);
    nodes.forEach(node => { node.inert = !!active; });
  }

  function billCloseDetail() {
    billQ('modal-detail').hidden = true;
    if (billQ('modal-confirm').hidden) billSetModalBackgroundInert(false);
    if (billModalReturnFocus && billModalReturnFocus.isConnected) {
      try { billModalReturnFocus.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    }
    billModalReturnFocus = null;
  }

  function billConfirmAction(title, message) {
    return new Promise(resolve => {
      billConfirmResolver = resolve;
      billQ('confirm-title').textContent = title;
      billQ('confirm-message').textContent = message;
      billModalReturnFocus = document.activeElement;
      billQ('modal-confirm').hidden = false;
      billSetModalBackgroundInert(true);
      const cancel = billQ('confirm-cancel');
      if (cancel) cancel.focus();
    });
  }
  function billResolveConfirm(value) {
    billQ('modal-confirm').hidden = true;
    if (billQ('modal-detail').hidden) billSetModalBackgroundInert(false);
    if (billModalReturnFocus && billModalReturnFocus.isConnected) {
      try { billModalReturnFocus.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    }
    billModalReturnFocus = null;
    if (billConfirmResolver) { const resolve = billConfirmResolver; billConfirmResolver = null; resolve(value); }
  }

  /* -------------------------------------------------------------- 事件绑定 */
  function billBindAll() {
    if (billBound) return;
    billBound = true;
    billView.querySelectorAll('.bill-nav-item').forEach(btn => {
      btn.addEventListener('click', () => billShowPage(btn.dataset.billPage));
    });
    billView.querySelectorAll('[data-bill-pin]').forEach(btn => {
      btn.addEventListener('click', () => {
        togglePin(btn.dataset.billPin);
        billSyncPinButtons();
        try { btn.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
      });
    });
    billView.querySelectorAll('[data-acceptance-tab]').forEach(btn => {
      btn.addEventListener('click', () => billShowAcceptanceTab(btn.dataset.acceptanceTab));
      btn.addEventListener('keydown', e => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        const next = btn.dataset.acceptanceTab === 'info' ? 'return' : 'info';
        billShowAcceptanceTab(next);
        const target = billQ('acceptance-tab-' + next);
        if (target) target.focus();
      });
    });
    billView.querySelectorAll('[data-invoice-tab]').forEach(btn => {
      btn.addEventListener('click', () => billShowInvoiceTab(btn.dataset.invoiceTab));
      btn.addEventListener('keydown', e => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        const next = btn.dataset.invoiceTab === 'info' ? 'voucher' : 'info';
        billShowInvoiceTab(next);
        const target = billQ('invoice-tab-' + next);
        if (target) target.focus();
      });
    });
    // 系统设置已统一收敛到侧栏，顶部不再保留重复入口
    const topSettings = billQ('top-settings');
    if (topSettings) topSettings.addEventListener('click', () => billShowPage('settings'));
    billQ('config-chip').addEventListener('click', () => billShowPage('settings'));
    billQ('back-btn').addEventListener('click', () => {
      if (billAnyBusy()) {
        billToast('任务处理中，请先停止或等待完成。', 'warn');
        return;
      }
      showHome(true);
    });
    billQ('save-config').addEventListener('click', billSaveConfig);
    billQ('clear-config').addEventListener('click', billClearConfig);
    billQ('recognize-mode').addEventListener('change', e => billSetRecognizeMode(e.target.value));
    billQ('toggle-secret').addEventListener('click', () => {
      const input = billQ('secret-key');
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      const button = billQ('toggle-secret');
      button.textContent = show ? '隐藏' : '显示';
      button.setAttribute('aria-pressed', String(show));
    });
    ['ocr-json', 'bank-ocr-json', 'acceptance-ocr-json', 'return-ocr-json'].forEach(id => {
      const input = billQ(id);
      if (!input) return;
      input.addEventListener('input', () => {
        billUpdateOcrSourceHints();
        billUpdateInvoiceControls();
      });
    });
    const returnZone = billQ('return-dropzone');
    const returnInput = billQ('return-file-input');
    returnZone.addEventListener('click', () => { if (!billState.returnTicket.running) returnInput.click(); });
    returnZone.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); returnZone.click(); }
    });
    returnInput.addEventListener('change', () => { billSetReturnFiles(returnInput.files); returnInput.value = ''; });
    ['dragover', 'drop'].forEach(evt => returnZone.addEventListener(evt, e => {
      e.preventDefault();
      if (evt === 'drop' && e.dataTransfer) billSetReturnFiles(e.dataTransfer.files);
    }));
    billQ('return-file-list').addEventListener('click', e => {
      const button = e.target.closest('[data-remove]');
      if (!button || billState.returnTicket.running) return;
      billState.returnTicket.files.splice(Number(button.dataset.remove), 1);
      billState.returnTicket.results = [];
      billState.returnTicket.analyses = [];
      billRenderReturnFiles();
      billRenderReturnResult();
      billSetReturnSummary();
      billSetProgress('return', 0);
      billSetStatus('return', billState.returnTicket.files.length
        ? `已选择 ${billState.returnTicket.files.length} 个文件` : '请选择票据文件');
    });
    const returnManual = billQ('return-chain-input');
    returnManual.addEventListener('input', () => {
      billState.returnTicket.text = returnManual.value;
      billState.returnTicket.analyses = [];
      billRenderReturnResult();
      billSetReturnSummary();
      billUpdateReturnControls();
      billSetStatus('return', returnManual.value.trim()
        ? '已补充背书链，点击「开始识别」重新检测' : '请选择票据文件');
    });
    billQ('return-check').addEventListener('click', billRunReturnCheck);
    billQ('return-stop').addEventListener('click', billStopReturnCheck);
    billQ('return-import').addEventListener('click', billImportReturnFromInfo);
    billQ('return-example').addEventListener('click', () => billSetReturnText(BILL_RETURN_EXAMPLE));
    billQ('return-export').addEventListener('click', billExportReturnResult);
    billQ('return-clear').addEventListener('click', billClearReturn);

    for (const mode of ['bank_slip', 'acceptance']) {
      const prefix = billPrefixOf(mode);
      const zone = billQ(prefix + '-dropzone');
      const input = billQ(prefix + '-file-input');
      zone.addEventListener('click', () => { if (!billState.bills[mode].running) input.click(); });
      zone.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); zone.click(); }
      });
      input.addEventListener('change', () => { billSetBillFiles(mode, input.files); input.value = ''; });
      ['dragover', 'drop'].forEach(evt => zone.addEventListener(evt, e => {
        e.preventDefault();
        if (evt === 'drop' && e.dataTransfer) billSetBillFiles(mode, e.dataTransfer.files);
      }));
      billQ(prefix + '-recognize').addEventListener('click', () => billStartRecognition(mode));
      billQ(prefix + '-stop').addEventListener('click', () => billStopRecognition(mode));
      billQ(prefix + '-export').addEventListener('click', () => billExportBills(mode));
      billQ(prefix + '-clear').addEventListener('click', () => billClearBills(mode));
      billQ(prefix + '-file-list').addEventListener('click', e => {
        const btn = e.target.closest('[data-remove]');
        if (!btn || billState.bills[mode].running) return;
        billState.bills[mode].files.splice(Number(btn.dataset.remove), 1);
        billState.bills[mode].results = [];
        billState.bills[mode].filter = 'all';
        billRenderBillFiles(mode);
        billRenderBillResults(mode);
        billUpdateBillSummary(mode);
        billSetProgress(prefix, 0);
        billSetStatus(prefix, billState.bills[mode].files.length
          ? `已选择 ${billState.bills[mode].files.length} 个文件`
          : '请选择票据文件');
      });
      billQ(prefix + '-filters').addEventListener('click', e => {
        const button = e.target.closest('[data-bill-filter]');
        if (!button) return;
        billState.bills[mode].filter = button.dataset.billFilter;
        billRenderBillResults(mode);
      });
      billQ(prefix + '-results').addEventListener('click', e => {
        const btn = e.target.closest('[data-details]');
        if (!btn) return;
        const panel = btn.closest('.bill-result-card').querySelector('.bill-result-details');
        if (!panel) return;
        const open = panel.classList.toggle('open');
        btn.textContent = open ? '收起详情' : '查看详情';
        btn.setAttribute('aria-expanded', String(open));
      });
    }

    const inv = billState.invoice;
    billQ('invoice-pick-folder').addEventListener('click', () => billQ('invoice-folder-input').click());
    billQ('invoice-pick-files').addEventListener('click', () => billQ('invoice-files-input').click());
    billQ('invoice-folder-input').addEventListener('change', e => {
      const files = Array.from(e.target.files || []);
      const folder = files.length && files[0].webkitRelativePath ? files[0].webkitRelativePath.split('/')[0] : '所选文件夹';
      billSetInvoiceFiles(files, folder);
      e.target.value = '';
    });
    billQ('invoice-files-input').addEventListener('change', e => {
      billSetInvoiceFiles(e.target.files, '所选文件');
      e.target.value = '';
    });
    // 直接拖入文件夹：不经过系统选择器，也不会出现上传确认 / 目录授权提示
    [['invoice-panel-info', 'invoice'], ['invoice-panel-voucher', 'voucher']].forEach(([panelId, kind]) => {
      const panel = billQ(panelId);
      if (!panel) return;
      const setDragging = on => panel.classList.toggle('is-dragover', on);
      ['dragenter', 'dragover'].forEach(evt => panel.addEventListener(evt, e => {
        if (!e.dataTransfer) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setDragging(true);
      }));
      panel.addEventListener('dragleave', e => {
        if (e.target === panel || !panel.contains(e.relatedTarget)) setDragging(false);
      });
      panel.addEventListener('drop', async e => {
        e.preventDefault();
        setDragging(false);
        const target = kind === 'voucher' ? billState.voucher : billState.invoice;
        if (target.running || target.stamping || target.merging) return;
        const dropped = await billCollectDroppedFiles(e.dataTransfer);
        if (!dropped.files.length) { billToast('没有找到可用的发票文件', 'warn'); return; }
        if (kind === 'voucher') billSetVoucherFiles(dropped.files, dropped.label || '拖入的发票');
        else billSetInvoiceFiles(dropped.files, dropped.label || '拖入的发票');
      });
    });
    billQ('invoice-include-sub').addEventListener('change', e => {
      inv.includeSub = e.target.checked;
      if (inv.running || inv.merging) return;
      if (!inv.sourceFiles.length) return;
      billSetInvoiceFiles(inv.sourceFiles, inv.folder);
      billToast(e.target.checked ? '已包含子文件夹中的发票' : '已只保留当前文件夹中的发票', 'info');
    });
    billQ('invoice-rescan').addEventListener('click', () => {
      if (inv.running || inv.merging) return;
      if (!inv.sourceFiles.length) { billQ('invoice-pick-folder').click(); return; }
      billSetInvoiceFiles(inv.sourceFiles, inv.folder);
      billToast('已重新扫描', 'info');
    });
    billQ('invoice-local-parse').addEventListener('click', () => billStartInvoiceParse(false));
    billQ('invoice-recognize').addEventListener('click', () => billStartInvoiceParse(true));
    billQ('invoice-stop').addEventListener('click', billStopInvoiceParse);
    billQ('invoice-merge').addEventListener('click', billMergeInvoices);
    billQ('invoice-export').addEventListener('click', billExportInvoices);
    billQ('invoice-clear-cache').addEventListener('click', billClearInvoiceCache);
    billQ('invoice-rename').addEventListener('click', billRenameInvoices);
    billQ('invoice-sort-mode').addEventListener('change', () => { billOnSortModeChange(); billScheduleAutoSort(0); });
    billQ('invoice-custom-order').addEventListener('input', () => billScheduleAutoSort(500));
    billQ('invoice-custom-order').addEventListener('change', () => billScheduleAutoSort(0));
    billQ('invoice-import-order').addEventListener('click', () => billQ('invoice-order-input').click());
    billQ('invoice-order-input').addEventListener('change', e => {
      billAppImportOrder(e.target.files && e.target.files[0]);
      e.target.value = '';
    });
    billQ('invoice-order-column').addEventListener('change', billOnOrderColumnChange);
    billQ('invoice-filter').addEventListener('input', e => {
      inv.filterText = e.target.value;
      billRenderInvoiceTable();
    });
    billQ('invoice-status-filter').addEventListener('change', e => {
      inv.filterStatus = e.target.value;
      billRenderInvoiceTable();
    });

    const voucher = billState.voucher;
    billQ('voucher-pick-folder').addEventListener('click', () => billQ('voucher-folder-input').click());
    billQ('voucher-pick-files').addEventListener('click', () => billQ('voucher-files-input').click());
    billQ('voucher-folder-input').addEventListener('change', e => {
      const files = Array.from(e.target.files || []);
      const folder = files.length && files[0].webkitRelativePath ? files[0].webkitRelativePath.split('/')[0] : '所选文件夹';
      billSetVoucherFiles(files, folder);
      e.target.value = '';
    });
    billQ('voucher-files-input').addEventListener('change', e => {
      billSetVoucherFiles(e.target.files, '所选文件');
      e.target.value = '';
    });
    billQ('voucher-include-sub').addEventListener('change', e => {
      voucher.includeSub = e.target.checked;
      if (voucher.running || voucher.stamping) return;
      if (!voucher.sourceFiles.length) return;
      billSetVoucherFiles(voucher.sourceFiles, voucher.folder);
    });
    billQ('voucher-rescan').addEventListener('click', () => {
      if (voucher.running || voucher.stamping) return;
      if (!voucher.sourceFiles.length) { billQ('voucher-pick-folder').click(); return; }
      billSetVoucherFiles(voucher.sourceFiles, voucher.folder);
      billToast('已重新扫描', 'info');
    });
    billQ('voucher-parse').addEventListener('click', billStartVoucherParse);
    billQ('voucher-stop').addEventListener('click', billStopVoucher);
    billQ('voucher-pick-excel').addEventListener('click', () => billQ('voucher-excel-input').click());
    billQ('voucher-excel-input').addEventListener('change', e => {
      billImportVoucherExcel(e.target.files && e.target.files[0]);
      e.target.value = '';
    });
    billQ('voucher-stamp').addEventListener('click', billStampVouchers);
    billQ('voucher-clear').addEventListener('click', billClearVouchers);
    const openInvoiceDetail = e => {
      const button = e.target.closest('[data-detail]');
      if (!button) return;
      billShowInvoiceDetail(Number(button.dataset.detail));
    };
    billQ('invoice-table-body').addEventListener('click', openInvoiceDetail);
    billQ('invoice-mobile-list').addEventListener('click', openInvoiceDetail);
    const outputPanel = billQ('invoice-output-panel');
    if (outputPanel) {
      outputPanel.addEventListener('toggle', () => {
        const label = outputPanel.querySelector('.bill-output-toggle');
        if (label) label.textContent = outputPanel.open ? '收起设置' : '展开设置';
      });
    }
    billQ('invoice-reset-template').addEventListener('click', billResetTemplate);
    billQ('invoice-sort-notice-detail').addEventListener('click', billShowSortNoticeDetail);
    ['invoice-prefix', 'invoice-start', 'invoice-digits', 'invoice-name-template'].forEach(id => {
      const el = billQ(id);
      el.addEventListener('input', billScheduleInvoicePreview);
      el.addEventListener('change', billScheduleInvoicePreview);
    });
    billQ('invoice-name-template').addEventListener('input', billRenderTemplateFields);
    billQ('invoice-template-fields').addEventListener('click', e => {
      if (billTemplateDragActive) return;
      const move = e.target.closest('.bill-chip-move[data-move]');
      if (move) {
        e.preventDefault();
        e.stopPropagation();
        const from = Number(move.dataset.index);
        billReorderTemplateField(from, from + Number(move.dataset.move));
        return;
      }
      const remove = e.target.closest('[data-remove]');
      if (remove) { e.preventDefault(); billRemoveTemplateFieldAt(Number(remove.dataset.remove)); return; }
      const selected = e.target.closest('.bill-selected-chip');
      if (selected) { billToggleTemplateField(selected.dataset.token); return; }
      const chip = e.target.closest('.bill-template-chip[data-field]');
      if (chip) billToggleTemplateField(chip.dataset.field);
    });
    const chips = billQ('invoice-template-fields');
    chips.addEventListener('dragstart', e => {
      const chip = e.target.closest('.bill-selected-chip');
      if (!chip || inv.running) { e.preventDefault(); return; }
      billTemplateDragActive = true;
      billTemplateDragIndex = Number(chip.dataset.index);
      chip.classList.add('dragging');
      if (e.dataTransfer) e.dataTransfer.setData('text/plain', String(billTemplateDragIndex));
    });
    chips.addEventListener('dragover', e => {
      const chip = e.target.closest('.bill-selected-chip');
      if (!chip || billTemplateDragIndex < 0) return;
      e.preventDefault();
      chips.querySelectorAll('.drag-over').forEach(x => x.classList.remove('drag-over'));
      chip.classList.add('drag-over');
    });
    chips.addEventListener('drop', e => {
      const chip = e.target.closest('.bill-selected-chip');
      if (!chip || billTemplateDragIndex < 0) return;
      e.preventDefault();
      billReorderTemplateField(billTemplateDragIndex, Number(chip.dataset.index));
      billTemplateDragIndex = -1;
      setTimeout(() => { billTemplateDragActive = false; }, 0);
    });
    chips.addEventListener('dragend', () => {
      billTemplateDragIndex = -1;
      chips.querySelectorAll('.dragging, .drag-over').forEach(x => x.classList.remove('dragging', 'drag-over'));
      setTimeout(() => { billTemplateDragActive = false; }, 0);
    });
    ['tax', 'k3', 'hbs'].forEach(kind => {
      const input = billQ('compare-' + kind);
      if (!input) return;
      const zone = input.closest('.bill-compare-upload') || input;
      input.addEventListener('change', e => {
        if (billState.compare.running) { e.target.value = ''; return; }
        if (!billCompareSetFile(kind, e.target.files && e.target.files[0])) e.target.value = '';
      });
      ['dragenter', 'dragover'].forEach(type => zone.addEventListener(type, e => {
        e.preventDefault();
        if (billState.compare.running) return;
        zone.classList.add('is-dragover');
      }));
      ['dragleave', 'dragend'].forEach(type => zone.addEventListener(type, e => {
        if (e.relatedTarget && zone.contains(e.relatedTarget)) return;
        zone.classList.remove('is-dragover');
      }));
      zone.addEventListener('drop', e => {
        e.preventDefault();
        zone.classList.remove('is-dragover');
        if (billState.compare.running) return;
        const files = e.dataTransfer && e.dataTransfer.files;
        const file = files && files[0];
        if (!file) return;
        try { input.files = files; } catch (err) { /* 某些环境不允许程序化赋值 FileList */ }
        if (!billCompareSetFile(kind, file)) input.value = '';
      });
      // 移除按钮在 <label> 内，必须拦住默认行为，否则会顺带弹出选择文件对话框
      const remove = billQ('compare-' + kind + '-remove');
      if (remove) remove.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        if (billState.compare.running) return;
        input.value = '';
        billCompareSetFile(kind, null);
      });
    });
    billQ('compare-run').addEventListener('click', billCompareRun);
    billQ('compare-clear').addEventListener('click', billCompareClear);
    const compareExport = billQ('compare-export');
    if (compareExport) compareExport.addEventListener('click', billCompareExport);
    const compareFilter = billQ('compare-filter');
    if (compareFilter) compareFilter.addEventListener('change', e => {
      billState.compare.filter = e.target.value || 'all';
      billCompareRender(billState.compare.rows, billState.compare.summary);
    });
    const compareTable = document.getElementById('bill-compare-table');
    if (compareTable && compareTable.tHead) {
      compareTable.tHead.addEventListener('click', e => {
        const th = e.target.closest('th[data-sort-key]');
        if (th) billCompareToggleSort(th.dataset.sortKey);
      });
      compareTable.tHead.addEventListener('keydown', e => {
        if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
        const th = e.target.closest('th[data-sort-key]');
        if (!th) return;
        e.preventDefault();
        billCompareToggleSort(th.dataset.sortKey);
      });
    }

    billQ('confirm-ok').addEventListener('click', () => billResolveConfirm(true));
    billQ('confirm-cancel').addEventListener('click', () => billResolveConfirm(false));
    billView.querySelectorAll('[data-bill-confirm-close]').forEach(el => el.addEventListener('click', () => billResolveConfirm(false)));
    billQ('detail-close').addEventListener('click', billCloseDetail);
    billView.querySelectorAll('[data-bill-detail-close]').forEach(el => el.addEventListener('click', billCloseDetail));
    document.addEventListener('keydown', e => {
      if (!document.body.classList.contains('bill-app-active')) return;
      const confirm = billQ('modal-confirm');
      const detail = billQ('modal-detail');
      if (confirm.hidden && detail.hidden) return;
      if (e.key === 'Tab') {
        trapModalFocus(e, confirm.hidden ? detail : confirm);
        return;
      }
      if (e.key !== 'Escape') return;
      if (!confirm.hidden) billResolveConfirm(false);
      if (!detail.hidden) billCloseDetail();
    });
  }

  /* -------------------------------------------------------- 三方对比 */
  // index 只是「认不出表头」时的兜底索引；正常按表头名定位，避免列顺序变动把金额/税额取反。
  // K3 序时簿用「摘要」存发票号码、「未钩稽金额」存不含税金额，按来源扩展别名，不影响税局/HBS。
  const BILL_COMPARE_COLS = {
    tax: { sheet: '发票基础信息', index: { number: 3, amount: 9, tax: 10, discount: -1, buyer: 7, date: 8, total: 11 } },
    k3: { sheet: '', index: { number: 0, tax: 24, discount: 27, total: 15 }, aliases: { number: ['摘要'], amount: ['未钩稽金额'] } },
    hbs: { sheet: '', index: { number: 5, amount: 18, tax: 19, discount: 17 } },
  };
  const BILL_COMPARE_SIDES = { tax: '税务局', k3: 'K3', hbs: 'HBS' };
  const BILL_COMPARE_SUPPORTED = /\.(xlsx|xlsm|xls|csv)$/i;
  const BILL_COMPARE_TOL = { quantity: 0.0001, price: 0.0001, rate: 0.0001, amount: 0.01, tax: 0.01, total: 0.01, discount: 0.01 };
  // 容差边界用极小量兜住浮点误差：例如 -1120.18 - (-1120.19) 在二进制里是 0.009999999999990905，
  // 直接和 0.01 比较会把「刚好差 1 分」误判成一致。
  const BILL_COMPARE_EPS = 1e-9;
  // 别名覆盖各地电子税务局 / K3 / HBS 的常见写法；「金额」这类宽泛词靠 BILL_COMPARE_FIELD_ORDER 让价税合计先占位
  const BILL_COMPARE_FIELDS = {
    number: { label: '发票号码', aliases: ['发票号码', '数电票号码', '数电发票号码', '全电发票号码', '电子发票号码', '数电票号', '发票号', '票号', '发票编号', '发票代码及号码'] },
    amount: { label: '不含税金额', aliases: ['不含税金额', '不含税价', '金额不含税', '不含税销售额', '销售额', '货款金额', '不含税', '金额'] },
    tax: { label: '税额', aliases: ['税额', '税额合计', '增值税额', '税金'] },
    total: { label: '价税合计', aliases: ['价税合计', '价税合计金额', '价税总额', '含税金额', '合计金额', '含税价合计'] },
    discount: { label: '折扣额', aliases: ['折扣金额', '折扣额', '折扣'] },
    buyer: { label: '购买方名称', aliases: ['购买方名称', '购方名称', '购买方', '受票方名称'] },
    date: { label: '开票日期', aliases: ['开票日期', '开具日期', '日期'] },
    quantity: { label: '数量', aliases: ['数量', '开票数量'] },
    price: { label: '单价', aliases: ['单价', '不含税单价'] },
    rate: { label: '税率', aliases: ['税率', '征收率'] },
  };
  // 定位顺序：价税合计先占位，避免「合计金额」被当成不含税「金额」
  const BILL_COMPARE_FIELD_ORDER = ['number', 'total', 'amount', 'tax', 'discount', 'buyer', 'date', 'quantity', 'price', 'rate'];
  // 参与数值比对的字段；数量/单价/税率只在该发票恰好一行明细时比对，避免多行明细误报
  const BILL_COMPARE_NUM_FIELDS = [
    { key: 'amount', digits: 2 },
    { key: 'tax', digits: 2 },
    { key: 'total', digits: 2 },
    { key: 'quantity', digits: 4 },
    { key: 'price', digits: 4 },
    { key: 'rate', digits: 4 },
  ];
  const BILL_COMPARE_NOTE_KEYS = ['missing', 'extra', 'amount', 'tax', 'total', 'discount', 'quantity', 'price', 'rate'];
  // 「问题」列用的短标签，避免在窄列里堆长文本
  const BILL_COMPARE_SHORT_LABELS = {
    amount: '金额', tax: '税额', total: '价税合计', discount: '折扣',
    quantity: '数量', price: '单价', rate: '税率',
  };

  function billCompareSetStatus(text, isError) {
    const el = billQ('compare-status');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('is-error', !!isError);
  }

  function billCompareUpdateControls() {
    const c = billState.compare;
    const run = billQ('compare-run');
    const clear = billQ('compare-clear');
    const exp = billQ('compare-export');
    if (run) run.disabled = c.running || !c.tax || !c.k3;
    if (clear) clear.disabled = c.running || !(c.tax || c.k3 || c.hbs);
    if (exp) exp.disabled = c.running || !c.rows.length;
  }

  function billCompareSameFile(a, b) {
    return !!(a && b && a.name === b.name && a.size === b.size && a.lastModified === b.lastModified);
  }

  function billCompareStatusText() {
    const c = billState.compare;
    const missing = ['tax', 'k3'].filter(kind => !c[kind]).map(kind => BILL_COMPARE_SIDES[kind]);
    if (missing.length) return '请选择 ' + missing.join('、') + ' 文件';
    return c.hbs ? '三方文件已就绪，可以开始核对' : '税务局与 K3 已就绪，可直接核对（HBS 可选）';
  }

  function billCompareResetFilter() {
    const c = billState.compare;
    c.rows = [];
    c.filter = 'all';
    c.sort = { key: '', dir: '' };
    const select = billQ('compare-filter');
    if (select) select.value = 'all';
    billCompareApplySortMarks();
  }

  /* 上传区状态：按钮固定表示动作（选择/更换），文件名独立展示并可单独移除 */
  function billCompareSyncUpload(kind) {
    const file = billState.compare[kind];
    const input = billQ('compare-' + kind);
    const label = input && input.closest('.bill-compare-upload');
    const pick = billQ('compare-' + kind + '-pick');
    const chip = billQ('compare-' + kind + '-file');
    const nameEl = billQ('compare-' + kind + '-file-name');
    if (pick) pick.textContent = file ? '更换文件' : '选择文件';
    if (chip) chip.hidden = !file;
    if (nameEl) {
      nameEl.textContent = file ? file.name : '';
      nameEl.title = file ? file.name : '';
    }
    if (label) label.classList.toggle('has-file', !!file);
  }

  function billCompareSetFile(kind, file) {
    const c = billState.compare;
    if (c.running) return false;
    if (file && !BILL_COMPARE_SUPPORTED.test(file.name || '')) {
      billToast('三方对比只支持 Excel / CSV 文件，当前文件：' + (file.name || '未命名'), 'warn');
      return false;
    }
    if (file) {
      const clash = ['tax', 'k3', 'hbs'].find(other => other !== kind && billCompareSameFile(c[other], file));
      if (clash) {
        billToast('该文件与「' + BILL_COMPARE_SIDES[clash] + '」选择的是同一个文件，请重新选择。', 'warn');
        return false;
      }
    }
    c[kind] = file || null;
    c.diffs = [];
    c.summary = '';
    billCompareResetFilter();
    billCompareRender([], null);
    billCompareSetStatus(billCompareStatusText());
    billCompareUpdateControls();
    billCompareSyncUpload(kind);
    return true;
  }

  // 金额解析：无法识别的值返回 NaN（而不是静默当 0），由调用方计入「无法解析」并在结果里提示
  function billCompareNumber(value, field) {
    if (value == null) return NaN;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return NaN;
      return field === 'rate' && Math.abs(value) > 1 ? value / 100 : value;
    }
    let text = String(value).trim();
    if (!text) return NaN;
    if (/^[-—–－一/／]+$/.test(text)) return NaN; // 占位横线按缺失处理，不能当成 0
    const percent = /[%％]/.test(text);
    text = text.replace(/[,\s\u3000¥￥$%％]/g, '');
    let negative = false;
    const bracket = /^[（(](.*?)[）)]$/.exec(text); // 会计格式负数：(1,234.56)
    if (bracket) { negative = true; text = bracket[1]; }
    if (/-$/.test(text)) { negative = true; text = text.slice(0, -1); } // 尾负号：1,234.56-
    if (/^-/.test(text)) { negative = true; text = text.slice(1); }
    text = text.replace(/[^\d.]/g, ''); // 去掉「元」等残留单位
    if (!text || text === '.') return NaN;
    let num = Number(text);
    if (!Number.isFinite(num)) return NaN;
    if (percent) num /= 100;
    else if (field === 'rate' && Math.abs(num) > 1) num /= 100;
    return negative ? -num : num;
  }

  function billCompareNormInvoice(value) {
    if (value == null) return '';
    const text = String(value)
      // NFKC 把全角数字「２６３３」转半角；零宽空格/词连接符是 Excel 复制粘贴最常见的隐形脏字符
      .normalize('NFKC')
      .replace(/^'/, '')
      .replace(/^="(.*)"$/, '$1')
      .replace(/[\s\u3000\u200B-\u200D\u2060\uFEFF]/g, '')
      .replace(/\.0+$/, '');
    return /^\d+$/.test(text) ? text.replace(/^0+(?=\d)/, '') : text;
  }

  // 号码在 Excel 里是数字时，raw:false 会给科学计数法或已截断的显示值；用 raw:true 的原始整数兜底。
  // 超过安全整数的长号码（如 20 位数电票号存成数字）精度已丢失，宁可跳过也不能拿去错配。
  // 号码带前缀（No.2633…、发票号：2633…）时取唯一一段数字；出现两段（发票代码+号码）则跳过，不猜。
  function billCompareInvoiceNo(textValue, rawValue) {
    if (typeof rawValue === 'number' && !Number.isSafeInteger(rawValue)) return '';
    let text = billCompareNormInvoice(textValue);
    if (/^\d+$/.test(text)) return text;
    if (/^[+-]?\d+(?:\.\d+)?[eE][+-]?\d+$/.test(text)) {
      if (typeof rawValue === 'number' && Number.isSafeInteger(rawValue) && rawValue > 0) return String(rawValue);
      const rawText = billCompareNormInvoice(rawValue);
      return /^\d+$/.test(rawText) ? rawText : text;
    }
    const groups = text.match(/\d{5,}/g) || [];
    if (groups.length === 1) return groups[0];
    if (groups.length > 1) return '';
    return text;
  }

  // 表尾的合计/小计行会被误当成发票明细，必须跳过；只认短标签，避免把「合计科技有限公司」之类的购方名称误判
  function billCompareIsSummaryRow(row) {
    if (!Array.isArray(row)) return false;
    for (const cell of row) {
      const text = String(cell == null ? '' : cell)
        .normalize('NFKC')
        .replace(/[\s\u3000]/g, '')
        .replace(/[:：]$/, '');
      if (!text) continue;
      // 覆盖「合计行 / 价税合计 / 金额合计 / 小写合计 / 本页金额合计」等常见表尾写法；
      // 纯标签限制字数，避免误伤「合计科技有限公司」等企业名；带数字的标签（如「总金额660264.73」）单独放行。
      if (text.length <= 8) {
        if (/^(?:合计|小计|总计|累计|共计)(?:行|金额|税额|价税)?$/.test(text)) return true;
        if (/^(?:本页|以上)?(?:价税|金额|税额|小写)?(?:合计|小计)(?:金额|税额)?$/.test(text)) return true;
      }
      if (text.length <= 30 && /^(?:总金额|总计|合计|价税合计|小写合计)[\d.,元]+$/.test(text)) return true;
    }
    return false;
  }

  function billCompareNormHead(text) {
    return String(text == null ? '' : text).replace(/[\s\u3000]+/g, '').replace(/[()（）]/g, '');
  }

  function billCompareHeadList(header) {
    return (Array.isArray(header) ? header : []).map(billCompareNormHead);
  }

  function billCompareExactCol(heads, field, cfg) {
    const extra = (cfg && cfg.aliases && cfg.aliases[field]) || [];
    const aliases = BILL_COMPARE_FIELDS[field].aliases.concat(extra).map(billCompareNormHead);
    for (let i = 0; i < heads.length; i++) {
      if (heads[i] && aliases.includes(heads[i])) return i;
    }
    return -1;
  }

  function billCompareHeaderMatches(cells, cfg) {
    const heads = cells.map(billCompareNormHead);
    let matched = 0;
    BILL_COMPARE_FIELD_ORDER.forEach(field => {
      if (billCompareExactCol(heads, field, cfg) >= 0) matched += 1;
    });
    return matched;
  }

  // 表头行判定：号码列（含来源专属别名）精确命中就认定是表头行
  // 搜索范围放宽到前 30 行，覆盖电子税务局导出里「大标题 + 查询条件」在多行的情况
  function billCompareLocateHeader(rows, cfg) {
    if (!Array.isArray(rows)) return -1;
    const limit = Math.min(rows.length, 30);
    for (let i = 0; i < limit; i++) {
      const heads = billCompareHeadList(rows[i]);
      if (!heads.length) continue;
      if (billCompareExactCol(heads, 'number', cfg) >= 0) return i;
    }
    return -1;
  }

  // 电子税务局的导出常见「两行表头」：上一行是大类（如 购买方信息），下一行是具体列（名称/识别号）。
  // 逐列取第一个非空标题，能识别的字段更多时按两行表头处理。
  function billCompareHeaderLayout(rows, headerRow, cfg) {
    const primary = rows[headerRow] || [];
    const secondary = rows[headerRow + 1] || [];
    const widened = [];
    const width = Math.max(primary.length, secondary.length);
    for (let i = 0; i < width; i++) {
      widened.push(billCompareNormHead(primary[i]) ? primary[i] : secondary[i]);
    }
    if (billCompareHeaderMatches(widened, cfg) > billCompareHeaderMatches(primary, cfg)) {
      return { cells: widened, span: 2 };
    }
    return { cells: primary, span: 1 };
  }

  // 表头认不出来时，按「8 位以上连续数字」的命中数自动找发票号码列，而不是盲用兜底索引
  function billCompareDetectNumberCol(rows, from) {
    const start = Math.max(0, from);
    const end = Math.min(rows.length, start + 100);
    let width = 0;
    for (let i = start; i < end; i++) width = Math.max(width, (rows[i] || []).length);
    let best = -1;
    let bestHits = 0;
    for (let c = 0; c < width; c++) {
      let hits = 0;
      for (let i = start; i < end; i++) {
        const text = billCompareNormInvoice((rows[i] || [])[c]);
        if (/^\d{5,}$/.test(text) && !/^0+$/.test(text)) hits += 1;
      }
      if (hits > bestHits) { bestHits = hits; best = c; }
    }
    return bestHits >= 2 ? best : -1;
  }

  // 「发票号码」与「数电发票号码」常常同表共存：老税控票填前者、数电票填后者，必须两列一起看
  function billCompareNumberColumns(cells, cfg) {
    const list = [];
    for (let i = 0; i < cells.length; i++) {
      const head = billCompareNormHead(cells[i]);
      if (!head) continue;
      if (billCompareExactCol([head], 'number', cfg) >= 0) list.push(i);
    }
    return list;
  }

  function billCompareResolveCols(data, cfg) {
    const fields = BILL_COMPARE_FIELD_ORDER;
    const cols = {};
    if (!(data.headerRow >= 0)) {
      // 号码列不在表头里（如导出时表头缺失）：先自动定位号码列，
      // 再尽量找一行「部分表头」，让税额/价税合计等字段仍按列名识别，而不是全部退回兜底索引。
      const detected = billCompareDetectNumberCol(data.text, 0);
      let width = 0;
      for (const row of data.text) width = Math.max(width, (row || []).length);
      let partialRow = -1;
      let partialHeads = null;
      for (let i = 0; i < Math.min(data.text.length, 10); i++) {
        const heads = billCompareHeadList(data.text[i]);
        let matched = 0;
        BILL_COMPARE_FIELD_ORDER.forEach(field => {
          if (field !== 'number' && billCompareExactCol(heads, field, cfg) >= 0) matched += 1;
        });
        if (matched >= 2) { partialRow = i; partialHeads = heads; break; }
      }
      const used = new Set();
      const partial = {};
      if (detected >= 0) { partial.number = detected; used.add(detected); }
      if (partialHeads) {
        BILL_COMPARE_FIELD_ORDER.forEach(field => {
          if (field === 'number') return;
          const at = billCompareExactCol(partialHeads, field, cfg);
          if (at >= 0 && !used.has(at)) { partial[field] = at; used.add(at); }
        });
      }
      fields.forEach(field => {
        if (partial[field] != null) { cols[field] = partial[field]; return; }
        if (field === 'number') { cols[field] = detected; return; }
        const fallback = cfg.index[field] == null ? -1 : cfg.index[field];
        cols[field] = fallback >= 0 && fallback < width ? fallback : -1;
      });
      return {
        headerRow: partialRow >= 0 ? partialRow : 0,
        dataStart: partialRow >= 0 ? partialRow + 1 : 1,
        headerSpan: partialRow >= 0 ? 1 : 0,
        headerFound: false,
        partialHeaderRow: partialRow,
        detectedNumber: detected >= 0,
        numberCols: detected >= 0 ? [detected] : [],
        cols,
      };
    }
    const layout = billCompareHeaderLayout(data.text, data.headerRow, cfg);
    const heads = billCompareHeadList(layout.cells);
    const used = new Set();
    const numberCols = billCompareNumberColumns(layout.cells, cfg);
    if (numberCols.length) {
      cols.number = numberCols[0];
      numberCols.forEach(c => used.add(c));
    }
    // 第一轮只做精确匹配，先占住明确的列
    fields.forEach(field => {
      if (cols[field] != null) return;
      const at = billCompareExactCol(heads, field, cfg);
      if (at >= 0 && !used.has(at)) { cols[field] = at; used.add(at); }
    });
    // 第二轮对剩余字段做「包含且唯一」匹配，但不得占用已被占用的列
    // （例如「不含税金额」包含「含税金额」，不能让它被误认成价税合计列）
    fields.forEach(field => {
      if (cols[field] != null) return;
      const extra = (cfg && cfg.aliases && cfg.aliases[field]) || [];
      const aliases = BILL_COMPARE_FIELDS[field].aliases.concat(extra).map(billCompareNormHead);
      const hits = [];
      for (let i = 0; i < heads.length; i++) {
        if (!heads[i] || used.has(i)) continue;
        if (aliases.some(alias => heads[i].includes(alias))) hits.push(i);
      }
      if (hits.length === 1) { cols[field] = hits[0]; used.add(hits[0]); }
    });
    let width = 0;
    for (const row of data.text) width = Math.max(width, (row || []).length);
    fields.forEach(field => {
      if (cols[field] != null) return;
      const fallback = cfg.index[field] == null ? -1 : cfg.index[field];
      cols[field] = fallback >= 0 && fallback < width ? fallback : -1;
    });
    if (!numberCols.length && cols.number >= 0) numberCols.push(cols.number);
    return {
      headerRow: data.headerRow,
      dataStart: data.headerRow + layout.span,
      headerSpan: layout.span,
      headerFound: true,
      detectedNumber: numberCols.length > 0,
      numberCols,
      cols,
    };
  }

  // 读取工作簿：指定工作表不存在直接报错；未指定时在全部工作表里选「有效发票行最多」的那张
  async function billCompareReadFile(file, cfg) {
    if (!file) throw new Error('缺少 Excel 文件');
    if (typeof XLSX === 'undefined') throw new Error('Excel 解析库未加载');
    const book = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const all = book.SheetNames || [];
    if (!all.length) throw new Error('工作簿中没有工作表：' + file.name);
    let candidates = all;
    if (cfg.sheet) {
      if (!all.includes(cfg.sheet)) {
        throw new Error('「' + file.name + '」中找不到工作表「' + cfg.sheet + '」，可用工作表：' + all.join('、'));
      }
      // 指定工作表优先，但当它是空表/说明页时允许回退到其他工作表取数据量最大的那张
      candidates = [cfg.sheet].concat(all.filter(name => name !== cfg.sheet));
    }
    const buildSheet = name => {
      const sheet = book.Sheets[name];
      if (!sheet) return null;
      return {
        name,
        // 两数组必须按同一行号对齐；blankrows:false 会按各自的值删行，公式显示为空时会错位
        text: XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '', blankrows: true }),
        raw: XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '', blankrows: true }),
      };
    };
    const scoreOfSheet = data => {
      data.headerRow = billCompareLocateHeader(data.text, cfg);
      let cols = [];
      let start = 0;
      if (data.headerRow >= 0) {
        const layout = billCompareHeaderLayout(data.text, data.headerRow, cfg);
        cols = billCompareNumberColumns(layout.cells, cfg);
        start = data.headerRow + layout.span;
      } else {
        const detected = billCompareDetectNumberCol(data.text, 0);
        if (detected >= 0) cols = [detected];
      }
      if (!cols.length) return -1;
      let score = 0;
      for (let i = start; i < data.text.length; i++) {
        const row = data.text[i] || [];
        const rawRow = data.raw[i] || [];
        for (const col of cols) {
          if (/\d{5,}/.test(billCompareInvoiceNo(row[col], rawRow[col]))) { score += 1; break; }
        }
      }
      return score;
    };
    let best = null;
    for (const name of candidates) {
      const data = buildSheet(name);
      if (!data) continue;
      data.score = scoreOfSheet(data);
      // 指定工作表一旦有有效数据就直接用它，避免被「行数更多」的汇总表顶掉
      if (cfg.sheet && name === cfg.sheet) {
        if (data.score > 0) return data;
        best = best || data;
        continue;
      }
      if (!best || data.score > best.score) best = data;
    }
    if (!best) throw new Error('工作簿中没有可读取的工作表：' + file.name);
    return best;
  }

  function billCompareAggregate(data, cfg, label) {
    const resolved = billCompareResolveCols(data, cfg);
    const { headerRow, headerFound, cols } = resolved;
    const numberCols = resolved.numberCols && resolved.numberCols.length
      ? resolved.numberCols
      : (cols.number >= 0 ? [cols.number] : []);
    const has = {
      amount: cols.amount >= 0,
      tax: cols.tax >= 0,
      total: cols.total >= 0,
      discount: cols.discount >= 0,
      quantity: cols.quantity >= 0,
      price: cols.price >= 0,
      rate: cols.rate >= 0,
    };
    // 缺「不含税金额」列但价税合计和税额都在时，用 价税合计 - 税额 兜底派生
    const deriveAmount = !has.amount && has.total && has.tax;
    if (deriveAmount) has.amount = true;
    const stats = {
      label, sheet: data.name, headerRow, headerFound, cols,
      headerSpan: resolved.headerSpan, detectedNumber: resolved.detectedNumber,
      partialHeaderRow: resolved.partialHeaderRow == null ? -1 : resolved.partialHeaderRow,
      rows: 0, valid: 0, summaryRows: 0, emptyNumberRows: 0, emptyNumberSamples: [], skippedRows: 0, badValues: 0,
      largeNumeric: 0, samples: [],
    };
    const readNum = (row, field) => {
      if (!has[field]) return null;
      const raw = row[cols[field]];
      if (raw == null) return null;
      const rawText = String(raw).trim();
      if (!rawText || /^[-—–－一/／]+$/.test(rawText)) return null;
      const value = billCompareNumber(raw, field);
      if (Number.isNaN(value)) { stats.badValues += 1; return null; }
      return value;
    };
    const map = new Map();
    for (let i = resolved.dataStart || 0; i < data.text.length; i++) {
      const row = data.text[i] || [];
      const rawRow = data.raw[i] || [];
      stats.rows += 1;
      if (billCompareIsSummaryRow(row)) { stats.summaryRows += 1; continue; }
      // 「发票号码」与「数电发票号码」同表共存时，逐行取第一个非空的号码列
      let noCol = numberCols.length ? numberCols[0] : -1;
      let noCell = null;
      for (const col of numberCols) {
        if (billCompareNormInvoice(row[col])) { noCol = col; noCell = row[col]; break; }
      }
      const rawNo = noCol >= 0 ? rawRow[noCol] : null;
      // 超过 15 位的数值型号码在 Excel 里已丢精度，单独计数，报错时给可直接照做的提示
      if (typeof rawNo === 'number' && !Number.isSafeInteger(rawNo)) stats.largeNumeric += 1;
      const cellText = billCompareNormInvoice(noCell);
      if (stats.samples.length < 3) {
        const sample = cellText || (rawNo == null ? '' : String(rawNo));
        if (sample) stats.samples.push(sample.slice(0, 40));
      }
      const no = billCompareInvoiceNo(noCell, rawNo);
      if (!no) {
        // 单元格有值却认不出来（脏字符/多段数字/超长数值）时跳过，绝不能并到上一张发票上
        if (cellText) { stats.skippedRows += 1; continue; }
        // 票号为空的行一律不并入相邻发票（合计行已在上面跳过），带金额的行单独提醒
        const hasMoney = ['amount', 'tax', 'total', 'discount', 'quantity', 'price']
          .some(field => readNum(row, field) != null);
        if (hasMoney) {
          stats.emptyNumberRows += 1;
          if (stats.emptyNumberSamples.length < 5) stats.emptyNumberSamples.push(i + 1);
        } else {
          stats.skippedRows += 1;
        }
        continue;
      }
      if (!/\d{5,}/.test(no) || /^0+$/.test(no)) {
        stats.skippedRows += 1;
        continue;
      }
      let rec = map.get(no);
      if (!rec) {
        rec = {
          number: no, amount: 0, tax: 0, total: 0, discount: 0, quantity: 0, price: 0, rate: 0,
          buyer: '', date: '', rows: 0, has: { ...has }, filled: {},
        };
        map.set(no, rec);
      }
      if (!rec.buyer && cols.buyer >= 0) rec.buyer = String(row[cols.buyer] == null ? '' : row[cols.buyer]).trim();
      if (!rec.date && cols.date >= 0) rec.date = String(row[cols.date] == null ? '' : row[cols.date]).trim();
      ['amount', 'tax', 'total', 'discount'].forEach(field => {
        if (deriveAmount && field === 'amount') return; // 金额由价税合计-税额派生，不单独累加
        const value = readNum(row, field);
        if (value != null) { rec[field] += value; rec.filled[field] = true; }
      });
      if (has.quantity) {
        const value = readNum(row, 'quantity');
        if (value != null) { rec.quantity += value; rec.filled.quantity = true; }
      }
      // 单价/税率只取首行，且只在该发票恰好一行明细时参与比对
      if (has.price && rec.rows === 0) {
        const value = readNum(row, 'price');
        if (value != null) { rec.price = value; rec.filled.price = true; }
      }
      if (has.rate && rec.rows === 0) {
        const value = readNum(row, 'rate');
        if (value != null) { rec.rate = value; rec.filled.rate = true; }
      }
      rec.rows += 1;
      stats.valid += 1;
    }
    if (deriveAmount) {
      map.forEach(rec => {
        rec.amount = rec.total - rec.tax;
        rec.filled.amount = !!(rec.filled.total && rec.filled.tax);
      });
    }
    return { map, stats, cols, has, numberCols, deriveAmount };
  }

  function billCompareDiff(side, number, field, base, other, note) {
    return { side, number, field, base, other, note };
  }

  function billCompareRowMatches(row, filter) {
    if (!filter || filter === 'all') return true;
    return filter.split(',').some(key => (row.notes[key] || []).length > 0);
  }

  /* 表头点击排序：缺值（'—'）固定排在末尾，不随方向翻转 */
  function billCompareSortValue(row, key) {
    if (key === 'index') return row.index;
    if (key === 'problem') return row.problemCount || 0;
    if (key === 'number' || key === 'buyer' || key === 'date') return row[key] || '';
    const text = row[key];
    if (typeof text !== 'string' || !text || text === '—') return null;
    const num = billCompareNumber(text, key);
    return Number.isFinite(num) ? num : null;
  }

  function billCompareSortRows(rows) {
    const sort = billState.compare.sort || { key: '', dir: '' };
    if (!sort.key || !sort.dir) return rows;
    const dir = sort.dir === 'desc' ? -1 : 1;
    return rows.slice().sort((a, b) => {
      const va = billCompareSortValue(a, sort.key);
      const vb = billCompareSortValue(b, sort.key);
      const na = va == null;
      const nb = vb == null;
      if (na && nb) return a.index - b.index;
      if (na) return 1;
      if (nb) return -1;
      const result = typeof va === 'string' || typeof vb === 'string'
        ? String(va).localeCompare(String(vb), 'zh-Hans-CN', { numeric: true })
        : va - vb;
      return result === 0 ? a.index - b.index : dir * result;
    });
  }

  function billCompareApplySortMarks() {
    const table = document.getElementById('bill-compare-table');
    if (!table || !table.tHead) return;
    const sort = billState.compare.sort || { key: '', dir: '' };
    table.tHead.querySelectorAll('th[data-sort-key]').forEach(th => {
      const active = !!sort.dir && th.dataset.sortKey === sort.key;
      if (active) {
        th.dataset.dir = sort.dir;
        th.setAttribute('aria-sort', sort.dir === 'asc' ? 'ascending' : 'descending');
      } else {
        delete th.dataset.dir;
        th.setAttribute('aria-sort', 'none');
      }
    });
  }

  function billCompareToggleSort(key) {
    const c = billState.compare;
    if (!c.rows.length) return;
    const cur = c.sort || { key: '', dir: '' };
    c.sort = { key, dir: cur.key === key && cur.dir === 'asc' ? 'desc' : 'asc' };
    billCompareRender(c.rows, c.summary);
  }

  function billCompareRender(rows, summary) {
    const c = billState.compare;
    const allRows = rows || c.rows || [];
    const shown = billCompareSortRows(allRows).filter(r => billCompareRowMatches(r, c.filter));
    const body = billQ('compare-diff-body');
    if (body) {
      body.innerHTML = '';
      shown.forEach(r => {
        const flags = field => (r.flags[field] || []).map(f => {
          const arrow = f.dir === 0 ? '!' : f.dir > 0 ? '↑' : '↓';
          const cls = f.dir === 0 ? 'is-self' : f.dir > 0 ? 'is-up' : 'is-down';
          return `<sup class="bill-compare-flag ${cls}" title="${escapeHtml(f.tip)}">${escapeHtml(f.side)}${arrow}</sup>`;
        }).join('');
        // 差异字段：错误值加删除线并打「误」角标，箭头移到右侧正确值上（方向按正确值相对错误值显示）
        const valueCell = field => {
          const wrong = (r.wrong && r.wrong[field]) || [];
          const base = r.correct && r.correct[field];
          if (!wrong.length || base == null) return escapeHtml(r[field]) + flags(field);
          const tip = (r.flags[field] || []).map(f => f.tip).join('；');
          const struck = wrong.map(v => `<del class="bill-compare-wrong">${escapeHtml(v)}`
            + `<sup class="bill-compare-flag is-wrong" title="${escapeHtml('错误数据：' + (tip || v))}">误</sup></del>`).join(' / ');
          const dirs = (r.flags[field] || []).map(f => f.dir).filter(d => d !== 0);
          const arrow = dirs.length ? (dirs.some(d => d > 0) ? '↓' : '↑') : '✓';
          return struck + '<span class="bill-compare-arrow">→</span>'
            + `<span class="bill-compare-correct">${escapeHtml(base)}`
            + `<sup class="bill-compare-flag is-correct" title="${escapeHtml('正确数据（比对基准）：' + base)}">${arrow}</sup></span>`;
        };
        const problems = BILL_COMPARE_NOTE_KEYS.flatMap(key => (r.notes[key] || []).map(text => ({ key, text })));
        const tips = r.tips && r.tips.length ? ' title="' + escapeHtml(r.tips.join('；')) + '"' : '';
        const problemCell = problems.length
          ? '<td class="bill-problem-cell"' + tips + '>' + problems
            .map(it => `<span class="bill-problem-chip is-${it.key}">${escapeHtml(it.text)}</span>`)
            .join('') + '</td>'
          : '<td class="bill-problem-cell">—</td>';
        const tr = document.createElement('tr');
        tr.innerHTML = `<td class="bill-compare-index">${r.index}</td>`
          + `<td class="bill-mono">${escapeHtml(r.number)}</td>`
          + `<td>${escapeHtml(r.buyer || '—')}</td>`
          + `<td>${escapeHtml(r.date || '—')}</td>`
          + `<td>${valueCell('amount')}</td>`
          + `<td>${valueCell('tax')}</td>`
          + `<td>${valueCell('total')}</td>`
          + `<td>${valueCell('discount')}</td>`
          + problemCell;
        body.appendChild(tr);
      });
    }
    const empty = billQ('compare-empty');
    if (empty) {
      empty.hidden = shown.length > 0;
      if (shown.length) {
        // 有数据时该提示已被隐藏，无需改文案
      } else if (!summary) {
        empty.textContent = '选择文件并开始核对后，这里会显示差异明细';
      } else if (c.filter === 'all' && !summary.diffs) {
        empty.textContent = '三方数据一致，未发现差异';
      } else {
        empty.textContent = '当前筛选条件下没有明细';
      }
    }
    const tableWrap = body && body.closest('.bill-table-wrap');
    if (tableWrap) tableWrap.hidden = shown.length === 0;
    const hint = billQ('compare-summary');
    if (hint) {
      if (!summary) {
        hint.textContent = '尚未核对';
      } else {
        const hbs = summary.hbs >= 0 ? ` · HBS ${summary.hbs} 张` : '';
        hint.textContent = `税务局 ${summary.tax} 张 · K3 ${summary.k3} 张${hbs} · 问题 ${summary.rows} 张 · 差异 ${summary.diffs} 处`
          + (c.filter === 'all' ? '' : ` · 当前显示 ${shown.length} 张`);
      }
    }
    const notice = billQ('compare-notice');
    if (notice) {
      const lines = summary && summary.warnings ? summary.warnings : [];
      notice.hidden = lines.length === 0;
      notice.classList.toggle('warn', lines.length > 0);
      const textEl = billQ('compare-notice-text');
      if (textEl) textEl.textContent = lines.join('；');
    }
    billCompareApplySortMarks();
  }

  function billCompareClear() {
    const c = billState.compare;
    if (c.running) return;
    c.tax = null; c.k3 = null; c.hbs = null; c.diffs = []; c.summary = '';
    billCompareResetFilter();
    ['tax', 'k3', 'hbs'].forEach(kind => {
      const input = billQ('compare-' + kind);
      if (input) input.value = '';
      const label = input && input.closest('.bill-compare-upload');
      if (label) label.classList.remove('is-dragover');
      billCompareSyncUpload(kind);
    });
    billCompareRender([], null);
    billCompareSetStatus(billCompareStatusText());
    billCompareUpdateControls();
  }

  function billCompareExport() {
    const c = billState.compare;
    if (!c.rows.length) {
      billToast('没有可导出的差异明细。', 'warn');
      return;
    }
    if (typeof XLSX === 'undefined') {
      billToast('Excel 解析库未加载，暂时无法导出。', 'warn');
      return;
    }
    const header = ['序号', '发票号码', '购买方名称', '开票日期', '不含税金额', '税额', '价税合计', '折扣额', '问题说明'];
    const cell = value => {
      if (typeof value !== 'string' || value === '' || value === '—') return value;
      const num = Number(value);
      return Number.isFinite(num) ? num : value;
    };
    const aoa = [header];
    c.rows.forEach(r => {
      aoa.push([
        r.index, r.number, r.buyer || '', r.date || '',
        cell(r.amount), cell(r.tax), cell(r.total), cell(r.discount),
        BILL_COMPARE_NOTE_KEYS.flatMap(key => r.notes[key] || []).join('；'),
      ]);
    });
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(aoa), '差异明细');
    const data = XLSX.write(book, { bookType: 'xlsx', type: 'array' });
    const blob = new Blob([data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    triggerDownload(blob, '三方对比差异_' + new Date().toISOString().slice(0, 10) + '.xlsx');
    billToast('已导出 ' + c.rows.length + ' 张差异明细。', 'info');
  }

  async function billCompareRun() {
    const c = billState.compare;
    if (c.running) return;
    if (!c.tax || !c.k3) {
      billToast('请先选择税务局与 K3 的 Excel 文件。', 'warn');
      return;
    }
    if (billCompareSameFile(c.tax, c.k3)
      || (c.hbs && (billCompareSameFile(c.tax, c.hbs) || billCompareSameFile(c.k3, c.hbs)))) {
      billToast('三方中存在重复选择同一个文件，核对结果必然全部一致，请确认文件是否选错。', 'warn');
      return;
    }
    c.running = true;
    billCompareUpdateControls();
    billCompareSetStatus('正在读取并核对三方 Excel…');
    try {
      const [taxData, k3Data, hbsData] = await Promise.all([
        billCompareReadFile(c.tax, BILL_COMPARE_COLS.tax),
        billCompareReadFile(c.k3, BILL_COMPARE_COLS.k3),
        c.hbs ? billCompareReadFile(c.hbs, BILL_COMPARE_COLS.hbs) : Promise.resolve(null),
      ]);
      const taxAgg = billCompareAggregate(taxData, BILL_COMPARE_COLS.tax, '税务局');
      const k3Agg = billCompareAggregate(k3Data, BILL_COMPARE_COLS.k3, 'K3');
      const hbsAgg = hbsData ? billCompareAggregate(hbsData, BILL_COMPARE_COLS.hbs, 'HBS') : null;
      // 空结果继续比对会产出成百上千条假「缺失」，这里直接失败并说清原因
      const emptyReason = agg => {
        const s = agg.stats;
        const numberCols = agg.numberCols && agg.numberCols.length ? agg.numberCols : [agg.cols.number];
        const parts = [
          '「' + s.sheet + '」' + (s.headerFound ? '表头在第 ' + (s.headerRow + 1) + ' 行' : '未识别到表头'),
          '发票号码取第 ' + numberCols.map(col => col + 1).join('/') + ' 列',
          '共 ' + s.rows + ' 行数据都无法取到有效号码',
        ];
        if (s.largeNumeric) parts.push('其中 ' + s.largeNumeric + ' 个号码是超过 15 位的数值，Excel 已丢失末位精度');
        if (s.samples.length) parts.push('号码列示例：' + s.samples.join(' / '));
        parts.push('请把发票号码列设为文本格式后重新导出');
        return parts.join('；') + '。';
      };
      const dumpRows = (label, data) => {
        if (data) console.warn('[三方对比] ' + label + ' 工作表「' + data.name + '」前 8 行：', data.text.slice(0, 8));
      };
      if (!taxAgg.map.size) {
        dumpRows('税务局', taxData);
        throw new Error('税务局文件中没有识别到有效发票号码：' + emptyReason(taxAgg));
      }
      if (!k3Agg.map.size) {
        dumpRows('K3', k3Data);
        throw new Error('K3 文件中没有识别到有效发票号码：' + emptyReason(k3Agg));
      }
      if (hbsAgg && !hbsAgg.map.size) {
        dumpRows('HBS', hbsData);
        throw new Error('HBS 文件中没有识别到有效发票号码：' + emptyReason(hbsAgg));
      }
      const fmt = (v, digits) => (typeof v === 'number' ? v.toFixed(digits == null ? 2 : digits) : String(v == null ? '' : v));
      const diffs = [];
      const others = [{ agg: k3Agg, label: 'K3' }];
      if (hbsAgg) others.push({ agg: hbsAgg, label: 'HBS' });

      // 以税务局为基准逐票比对；只比对双方都识别到的列，避免列缺失被误报成金额差异
      for (const [no, base] of taxAgg.map) {
        for (const side of others) {
          const other = side.agg.map.get(no);
          if (!other) {
            diffs.push(billCompareDiff(side.label, no, 'number', base.number, '缺失', side.label + ' 中未找到该发票'));
            continue;
          }
          for (const field of BILL_COMPARE_NUM_FIELDS) {
            if (!base.has[field.key] || !other.has[field.key]) continue;
            // 该行从未读到值（空白/占位横线）时不与 0 比较，避免把缺失值误报成差异
            if (!base.filled || !base.filled[field.key] || !other.filled || !other.filled[field.key]) continue;
            // 单价/税率只在这张发票恰好一行明细时才可比，多行明细的单价没有可比性
            if ((field.key === 'price' || field.key === 'rate') && (base.rows !== 1 || other.rows !== 1)) continue;
            const delta = base[field.key] - other[field.key];
            if (Math.abs(delta) + BILL_COMPARE_EPS >= BILL_COMPARE_TOL[field.key]) {
              diffs.push(billCompareDiff(
                side.label, no, field.key,
                fmt(base[field.key], field.digits), fmt(other[field.key], field.digits),
                '以税务局为准（差 ' + fmt(delta, field.digits) + '）'
              ));
            }
          }
        }
        // 税务局行内自洽：金额 + 税额 = 价税合计（允许折扣已在金额中扣减）
        if (base.has.total && base.has.amount && base.has.tax
          && base.filled.total && base.filled.amount && base.filled.tax) {
          const expect = base.amount + base.tax;
          let consistent = Math.abs(base.total - expect) < BILL_COMPARE_TOL.total - BILL_COMPARE_EPS;
          if (!consistent && base.has.discount) {
            consistent = Math.abs(base.total - (expect - base.discount)) < BILL_COMPARE_TOL.total - BILL_COMPARE_EPS;
          }
          if (!consistent) {
            diffs.push(billCompareDiff('税务局', no, 'totalSelf', fmt(expect), fmt(base.total), '金额+税额与价税合计不符'));
          }
        }
      }

      // 反向校验：K3/HBS 里多出来的发票，税务局侧没有
      for (const side of others) {
        for (const no of side.agg.map.keys()) {
          if (!taxAgg.map.has(no)) {
            diffs.push(billCompareDiff(side.label, no, 'number', '缺失', no, '税务局中未找到该发票'));
          }
        }
      }

      // K3 与 HBS 的折扣额互比；一方缺票已由「发票缺失/多出」报过，这里不再重复计数
      if (hbsAgg && k3Agg.has.discount && hbsAgg.has.discount) {
        for (const [no, k3] of k3Agg.map) {
          const hbs = hbsAgg.map.get(no);
          if (!hbs) continue;
          if (!k3.filled || !k3.filled.discount || !hbs.filled || !hbs.filled.discount) continue;
          const delta = k3.discount - hbs.discount;
          if (Math.abs(delta) + BILL_COMPARE_EPS >= BILL_COMPARE_TOL.discount) {
            diffs.push(billCompareDiff('K3/HBS', no, 'discount', fmt(k3.discount), fmt(hbs.discount), 'K3 与 HBS 不一致（差 ' + fmt(delta) + '）'));
          }
        }
      }

      const rowMap = new Map();
      function ensureCompareRow(no) {
        let row = rowMap.get(no);
        if (row) return row;
        const tax = taxAgg.map.get(no);
        const k3 = k3Agg.map.get(no);
        const hbs = hbsAgg ? hbsAgg.map.get(no) : null;
        const primary = tax || k3 || hbs;
        let discount = '—';
        if (k3 && k3.has.discount && k3.filled && k3.filled.discount) discount = fmt(k3.discount);
        else if (hbs && hbs.has.discount && hbs.filled && hbs.filled.discount) discount = fmt(hbs.discount);
        row = {
          number: no,
          index: 0,
          problemCount: 0,
          buyer: primary ? primary.buyer : '',
          date: primary ? primary.date : '',
          amount: primary && primary.has.amount && (!primary.filled || primary.filled.amount) ? fmt(primary.amount) : '—',
          tax: primary && primary.has.tax && (!primary.filled || primary.filled.tax) ? fmt(primary.tax) : '—',
          total: primary && primary.has.total && (!primary.filled || primary.filled.total) ? fmt(primary.total) : '—',
          discount,
          notes: {},
          tips: [],
          // 有独立列的字段才在数据列上打方向标记
          flags: { amount: [], tax: [], total: [], discount: [] },
          // 比对基准值（税务局）与各来源的差异值，用于在数据列显示「错误值 → 正确值」
          correct: {},
          wrong: {},
        };
        BILL_COMPARE_NOTE_KEYS.forEach(key => { row.notes[key] = []; });
        rowMap.set(no, row);
        return row;
      }
      diffs.forEach(d => {
        const row = ensureCompareRow(d.number);
        if (d.field === 'number') {
          // 缺失与多出分开存放，筛选「发票缺失」时不再混进「多出」
          if (d.other === '缺失') row.notes.missing.push(d.side + ' 缺失');
          else row.notes.extra.push(d.side + ' 多出');
          return;
        }
        // 有独立列的字段同时记住基准值与各来源的差异值，供明细单元格显示「错误值 → 正确值」
        if (['amount', 'tax', 'total', 'discount'].includes(d.field)) {
          if (row.correct[d.field] == null) row.correct[d.field] = d.base;
          if (!row.wrong[d.field]) row.wrong[d.field] = [];
          if (!row.wrong[d.field].includes(d.other)) row.wrong[d.field].push(d.other);
        }
        if (d.field === 'totalSelf') {
          row.notes.total.push('行内 金额+税额=' + d.base + ' ≠ 价税合计=' + d.other);
          row.flags.total.push({ side: '税局', dir: 0, tip: '税务局行内「金额+税额」与价税合计不符' });
          return;
        }
        const short = BILL_COMPARE_SHORT_LABELS[d.field] || d.field;
        const bucket = row.notes[d.field] ? row.notes[d.field] : row.notes.amount;
        bucket.push(d.side + ' ' + short + ' ' + d.other);
        if (d.note) row.tips.push(d.side + ' ' + short + '：' + d.note);
        if (row.flags[d.field]) {
          const base = billCompareNumber(d.base, d.field === 'totalSelf' ? 'total' : d.field);
          const other = billCompareNumber(d.other, d.field === 'totalSelf' ? 'total' : d.field);
          const dir = Number.isFinite(other) && Number.isFinite(base)
            ? (other > base ? 1 : other < base ? -1 : 0)
            : 0;
          row.flags[d.field].push({
            side: d.side === 'K3/HBS' ? 'HBS' : d.side,
            dir,
            tip: d.side + ' ' + short + ' ' + d.other + (d.note ? '（' + d.note + '）' : ''),
          });
        }
      });

      // 序号在排序后固定，切换筛选不会让同一张发票换号
      const rows = Array.from(rowMap.values())
        .sort((a, b) => a.number.localeCompare(b.number, 'zh-Hans-CN', { numeric: true }));
      rows.forEach((row, idx) => {
        row.index = idx + 1;
        row.problemCount = BILL_COMPARE_NOTE_KEYS.reduce((n, key) => n + (row.notes[key] || []).length, 0);
      });

      const warnings = [];
      [taxAgg, k3Agg, hbsAgg].filter(Boolean).forEach(agg => {
        const s = agg.stats;
        if (!s.headerFound) {
          const extra = Object.keys(agg.cols).filter(field => field !== 'number' && agg.cols[field] >= 0);
          const where = s.detectedNumber
            ? '已自动定位发票号码列（第 ' + (agg.cols.number + 1) + ' 列）'
            : '按兜底索引取发票号码列（第 ' + (agg.cols.number + 1) + ' 列）';
          if (s.partialHeaderRow >= 0) {
            warnings.push(s.label + ' 表头里没有「发票号码」列名，' + where
              + '，其余字段按第 ' + (s.partialHeaderRow + 1) + ' 行表头识别'
              + (extra.length ? '，请核对列顺序' : ''));
          } else {
            warnings.push(s.label + ' 未识别到发票表头，' + where
              + (extra.length ? '，其余列按兜底索引读取，请核对列顺序' : '，其余字段未参与比对'));
          }
        }
        if (agg.deriveAmount) {
          warnings.push(s.label + ' 没有不含税金额列，金额已按「价税合计 - 税额」派生');
        }
        if (s.emptyNumberRows) {
          const where = s.emptyNumberSamples.join('、') + (s.emptyNumberRows > s.emptyNumberSamples.length ? '…' : '');
          warnings.push(s.label + ' 有 ' + s.emptyNumberRows + ' 行发票号码为空但含金额（第 ' + where + ' 行），已跳过且未计入相邻发票，请核对原始数据');
        }
        if (s.skippedRows) warnings.push(s.label + ' 跳过 ' + s.skippedRows + ' 行无有效发票号码');
        if (s.badValues) warnings.push(s.label + ' 有 ' + s.badValues + ' 个金额/数量单元格无法解析，已忽略');
      });
      ['total', 'discount', 'quantity', 'price', 'rate'].forEach(field => {
        if (!taxAgg.has[field]) return;
        const lacking = [k3Agg, hbsAgg].filter(Boolean).filter(agg => !agg.has[field]);
        if (lacking.length) {
          warnings.push('税务局有「' + BILL_COMPARE_FIELDS[field].label + '」列，但 ' + lacking.map(agg => agg.stats.label).join('、') + ' 没有，该字段未参与比对');
        }
      });

      const summary = {
        tax: taxAgg.map.size,
        k3: k3Agg.map.size,
        hbs: hbsAgg ? hbsAgg.map.size : -1,
        diffs: diffs.length,
        rows: rows.length,
        warnings,
      };
      c.diffs = diffs;
      c.rows = rows;
      c.summary = summary;
      billCompareRender(rows, summary);
      billCompareSetStatus(rows.length ? `核对完成：${rows.length} 张发票存在差异` : '核对完成：三方数据一致');
      console.log('[三方对比] 核对完成', summary, {
        tax: c.tax.name, k3: c.k3.name, hbs: c.hbs ? c.hbs.name : '未上传',
        sheets: [taxAgg.stats.sheet, k3Agg.stats.sheet, hbsAgg ? hbsAgg.stats.sheet : '未上传'],
        columns: { tax: taxAgg.cols, k3: k3Agg.cols, hbs: hbsAgg ? hbsAgg.cols : null },
      });
      if (warnings.length) console.warn('[三方对比] 数据读取提示：', warnings);
      if (diffs.length) {
        console.warn('[三方对比] 发现 ' + diffs.length + ' 处不一致：');
        console.table(diffs.map(d => ({ 对比方: d.side, 发票号码: d.number, 字段: d.field, 基准值: d.base, 对比值: d.other, 说明: d.note })));
        diffs.forEach(d => console.warn('[三方对比] ' + [d.side, d.number, d.field, '基准=' + d.base, '对比=' + d.other, d.note].join(' | ')));
      } else {
        console.log('[三方对比] 未发现不一致。');
      }
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      console.error('[三方对比] 核对失败', err);
      billCompareSetStatus('核对失败：' + message, true);
      billToast('三方核对失败：' + message, 'warn');
    } finally {
      c.running = false;
      billCompareUpdateControls();
    }
  }

  const billApp = {
    state: billState,
    open(page) {
      billBindAll();
      billView.hidden = false;
      // 上次离开时若残留弹窗 inert，触摸事件会被整体屏蔽，进入时兜底解锁
      billSetModalBackgroundInert(false);
      document.body.classList.add('bill-app-active');
      billShowPage(page || 'bank', { fromRoute: true });
      billRenderBillFiles('bank_slip');
      billRenderBillResults('bank_slip');
      billUpdateBillSummary('bank_slip');
      billRenderBillFiles('acceptance');
      billRenderBillResults('acceptance');
      billUpdateBillSummary('acceptance');
      billShowAcceptanceTab(billState.acceptanceTab);
      billRenderReturnFiles();
      billRenderReturnResult();
      billSetReturnSummary();
      billUpdateReturnControls();
      billRenderTemplateFields();
      billRenderInvoiceTable();
      billUpdateInvoiceSummary();
      billUpdateInvoiceControls();
      billShowInvoiceTab(billState.invoiceTab);
      billRenderVoucherTable();
      billUpdateVoucherSummary();
      billUpdateVoucherControls();
      billOnSortModeChange();
      billUpdateNamePreview();
      billLoadConfig();
      billLoadRecognizeMode();
      billUpdateOcrSourceHints();
      window.scrollTo(0, 0);
    },
    close() {
      if (billConfirmResolver) billResolveConfirm(false);
      if (!billQ('modal-detail').hidden) billCloseDetail();
      billSetModalBackgroundInert(false);
      billView.hidden = true;
      document.body.classList.remove('bill-app-active');
    },
    showPage: billShowPage,
    showAcceptanceTab: billShowAcceptanceTab,
    showInvoiceTab: billShowInvoiceTab,
    setVoucherFiles: billSetVoucherFiles,
    parseVoucherLocal: billStartVoucherParse,
    stopVoucher: billStopVoucher,
    importVoucherExcel: billImportVoucherExcel,
    stampVouchers: billStampVouchers,
    setReturnFiles: billSetReturnFiles,
    setReturnText: billSetReturnText,
    importReturnFromInfo: billImportReturnFromInfo,
    checkReturnTicket: billRunReturnCheck,
    stopReturnTicket: billStopReturnCheck,
    exportReturnTicket: billExportReturnResult,
    setRecognizeMode: billSetRecognizeMode,
    setBillFiles: billSetBillFiles,
    scanFiles: billSetInvoiceFiles,
    parseLocal: () => billStartInvoiceParse(false),
    parseCloud: () => billStartInvoiceParse(true),
    recognizeBills: billStartRecognition,
    sort: () => billApplyInvoiceSort(false),
    rename: billRenameInvoices,
    merge: billMergeInvoices,
    exportInvoices: billExportInvoices,
    exportBills: billExportBills,
    importOrder: billAppImportOrder,
    refreshPreview: billRefreshPreview,
    showDetail: billShowInvoiceDetail,
    confirm: billConfirmAction,
    compare: billCompareRun,
    setCompareFiles(files) {
      if (billState.compare.running) return false;
      let ok = true;
      ['tax', 'k3', 'hbs'].forEach(kind => {
        if (!billCompareSetFile(kind, files && files[kind])) ok = false;
      });
      return ok;
    },
  };
  window.addEventListener('billapp:open', event => {
    const page = event && event.detail && event.detail.page;
    billApp.open(page);
  });
  window.addEventListener('billapp:close', () => billApp.close());
