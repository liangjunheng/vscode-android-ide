(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); } else { root.LogcatBuffer = factory(); }
})(this, function () {
  // 计算 UTF-8 字节数；输入为日志文本，输出用于内存上限计算的字节数。
  const utf8Bytes = (text) => new TextEncoder().encode(String(text)).byteLength;

  // 将单条消息截断到上限；输入为文本和字节上限，输出不会超过上限的可显示文本。
  const truncateUtf8 = (text, maxBytes) => {
    const value = String(text);
    const bytes = new TextEncoder().encode(value);
    return bytes.byteLength <= maxBytes ? value : new TextDecoder().decode(bytes.slice(0, maxBytes), { stream: true });
  };

  /**
   * 功能：保留队列中字节预算内的最新后缀并一次性移除旧前缀。
   * 输入：有序队列、字节上限和纯字节计量函数；前置为队列项按接收顺序追加。
   * 输出：原地更新队列并返回保留后缀的总字节数；最新项本身超限时与旧实现一致返回空队列。
   * 验证：tests/logcat-buffer.test.js 覆盖正常淘汰、超限项和默认容量下禁止逐项 shift。
   */
  const trimOldest = (items, maxBytes, sizeOf) => {
    let total = 0, first = items.length;
    while (first > 0) {
      const size = sizeOf(items[first - 1]);
      if (total + size > maxBytes) { break; }
      total += size;
      first--;
    }
    items.splice(0, first);
    return total;
  };

  return { utf8Bytes, truncateUtf8, trimOldest };
});
