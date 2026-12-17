  /* ============================================================
     9. 拖拽 / 选择文件
     ============================================================ */
  function addFiles(fileList) {
    if (state.busy) {
      showToast('任务处理中，不能修改文件列表。', 'warn');
      return;
    }
    const accept = (state.tool && state.tool.accept) || '';
    const incoming = [];
    for (const f of fileList) {
      const tokens = (accept || '*').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      const nameLc = f.name.toLowerCase();
      const ok = tokens.some(tok => {
        if (tok === '*') return true;
        if (tok === 'image/*') return /^image\//.test(f.type) || isImageFileName(nameLc);
        if (tok.charAt(0) === '.') return nameLc.endsWith(tok);
        // 未知 token 不能无条件放行（会让类型校验形同虚设），
        // 标准 MIME 写法按文件实际 type 精确匹配或按前缀匹配。
        const mime = (f.type || '').toLowerCase();
        if (tok.endsWith('/*')) return mime.startsWith(tok.slice(0, -1));
        return mime === tok;
      });
      if (!ok) {
        reportError(`文件类型不支持：${f.name}`);
        continue;
      }
      incoming.push(f);
    }
    let added = 0;
    if (state.tool && state.tool.single) {
      if (incoming.length > 1) showToast('仅保留第一个文件。', 'warn');
      if (incoming.length) {
        state.files.forEach(f => releasePreview(f));
        state.files = [incoming[0]];
        added = 1;
      }
    } else if (incoming.length) {
      const maxFiles = Number(state.tool && state.tool.maxFiles) || Infinity;
      const available = Math.max(0, maxFiles - state.files.length);
      if (incoming.length > available && Number.isFinite(maxFiles)) {
        showToast(`最多 ${maxFiles} 个文件，多余已忽略。`, 'warn');
      }
      const accepted = incoming.slice(0, available);
      state.files.push(...accepted);
      added = accepted.length;
    }
    if (added) {
      applyFileSort();
      renderFileList();
      clearResults();
    }
  }

  function canOpenFilePicker() {
    if (state.busy) {
      showToast('任务处理中，不能修改文件列表。', 'warn');
      return false;
    }
    if (state.tool && state.tool.single) return true;
    const maxFiles = Number((state.tool && state.tool.maxFiles) || Infinity);
    if (Number.isFinite(maxFiles) && state.files.length >= maxFiles) {
      showToast(`最多 ${maxFiles} 个文件，请先移除。`, 'warn');
      return false;
    }
    return true;
  }

  wsDropzone.addEventListener('click', () => {
    if (canOpenFilePicker()) wsFileInput.click();
  });
  wsDropzone.addEventListener('keydown', e => {
    if (state.busy) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (canOpenFilePicker()) wsFileInput.click();
    }
  });
  ['dragenter', 'dragover'].forEach(n => wsDropzone.addEventListener(n, e => {
    e.preventDefault(); e.stopPropagation();
    wsDropzone.classList.add('dragover');
  }));
  ['dragleave', 'drop'].forEach(n => wsDropzone.addEventListener(n, e => {
    e.preventDefault(); e.stopPropagation();
    wsDropzone.classList.remove('dragover');
  }));
  wsDropzone.addEventListener('drop', e => {
    if (e.dataTransfer && e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  });
  wsFileInput.addEventListener('change', e => {
    if (e.target.files && e.target.files.length) addFiles(e.target.files);
    e.target.value = '';
  });

  /* 目录选择（webkitdirectory）会递归返回子文件夹中的文件，
     这里只保留所选文件夹顶层的文件：相对路径应为「所选文件夹/文件名」两段。 */
  function isTopLevelOfSelectedFolder(file) {
    const rel = String((file && file.webkitRelativePath) || '').replace(/\\/g, '/');
    if (!rel) return true; // 非目录来源（无相对路径）不受层级限制
    return rel.split('/').filter(Boolean).length === 2;
  }

  /* 按文件名关键词筛选所选文件夹中的文件（大小写不敏感，仅匹配文件名本身）；
     未勾选「递归子文件夹」时只保留所选文件夹顶层的文件。 */
  function filesMatchingKeyword(fileList, keyword, recursive) {
    const needle = String(keyword || '').trim().toLowerCase();
    if (!needle) return [];
    return Array.from(fileList || []).filter(f =>
      f && f.name && f.name.toLowerCase().includes(needle) &&
      (recursive || isTopLevelOfSelectedFolder(f))
    );
  }

  function openFolderPickerByKeyword() {
    if (state.busy) {
      showToast('任务处理中，不能修改文件列表。', 'warn');
      return;
    }
    const keyword = wsKeywordInput.value.trim();
    if (!keyword) {
      showToast('请先输入文件名关键词。', 'warn');
      wsKeywordInput.focus();
      return;
    }
    if (!canOpenFilePicker()) return;
    wsFolderInput.click();
  }

  wsFolderBtn.addEventListener('click', openFolderPickerByKeyword);
  wsKeywordInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      openFolderPickerByKeyword();
    }
  });
  wsFolderInput.addEventListener('change', e => {
    const picked = Array.from(e.target.files || []);
    e.target.value = '';
    if (!picked.length) {
      showToast('所选文件夹中没有可上传的文件。', 'warn');
      return;
    }
    const keyword = wsKeywordInput.value.trim();
    const matched = filesMatchingKeyword(picked, keyword, !!(wsRecurseSub && wsRecurseSub.checked));
    if (!matched.length) {
      showToast(`所选文件夹中没有文件名包含「${keyword}」的文件。`, 'warn');
      return;
    }
    addFiles(matched);
  });

