    {
      id: 'pdf-img-merge', name: 'PDF、图片合并', cat: 'pdf', icon: 'img2pdf', minFiles: 2, accept: '.pdf,' + IMAGE_ACCEPT,
      acceptHint: 'PDF、JPG / PNG / APNG / WebP / GIF / BMP / TIFF / SVG 等图片',
      desc: '将多个 PDF 与图片按顺序合并为一个 PDF，支持两种格式混合选择并拖拽排序。',
      keywords: 'PDF合并 图片合并 图片转PDF 混合合并 merge img jpg png 合成 拼接',
      options: [
        { key: 'size', type: 'select', label: '图片页面尺寸', def: 'a4', choices: [['a4', 'A4（自动横竖，图片自适应居中）'], ['fit', '与图片同尺寸']] },
        { key: 'margin', type: 'number', label: '图片页边距 (pt)', def: 24, min: 0, max: 150 },
      ],
      async run(ctx) {
        const out = await PDFLib.PDFDocument.create();
        const useA4 = ctx.get('size') !== 'fit';
        const margin = Math.max(0, parseFloat(ctx.get('margin')) || 0);
        const A4 = [595.28, 841.89];
        let metadataCopied = false;
        for (let i = 0; i < ctx.files.length; i++) {
          ctx.progress(i, ctx.files.length, `正在合并第 ${i + 1}/${ctx.files.length} 个文件…`);
          const file = ctx.files[i];
          const isPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
          if (isPdf) {
            const src = await loadPdfDoc(file);
            if (!metadataCopied) {
              copyDocumentMetadata(out, src);
              metadataCopied = true;
            }
            const pages = await out.copyPages(src, src.getPageIndices());
            pages.forEach(p => out.addPage(p));
          } else {
            const img = await embedImageFile(out, file);
            const iw = img.width, ih = img.height;
            // 横图配横向页、竖图（含正方形）配纵向页，避免图片被大量留白挤小。
            const landscape = useA4 && iw > ih;
            const pw = useA4 ? (landscape ? A4[1] : A4[0]) : iw + margin * 2;
            const ph = useA4 ? (landscape ? A4[0] : A4[1]) : ih + margin * 2;
            const page = out.addPage([pw, ph]);
            const availW = pw - margin * 2, availH = ph - margin * 2;
            const s = Math.min(availW / iw, availH / ih);
            const w = iw * s, h = ih * s;
            page.drawImage(img, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
          }
        }
        return [{ name: 'PDF图片合并结果.pdf', blob: bytesToBlob(await out.save(), 'application/pdf') }];
      }
    },
