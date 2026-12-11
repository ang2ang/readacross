// Tesseract's initialization promise does not reject every language/core error.
// End a failed worker after delivering the error so a manual retry starts clean.
(() => {
  const send = self.postMessage.bind(self);
  self.postMessage = (message, ...args) => {
    send(message, ...args);
    if (message?.status === 'reject') self.close();
  };
  self.addEventListener('error', () => self.close());
})();
