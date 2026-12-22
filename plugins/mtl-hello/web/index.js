// Sample web plugin: one button in the note top bar that says hello.
export function activate(host) {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.plugin = 'mtl-hello';
  button.className =
    'flex items-center gap-1 rounded-md border border-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300 hover:border-slate-600 hover:text-slate-100';
  const label = () => (host.lang() === 'ko' ? '👋 인사' : '👋 Hello');
  button.textContent = label();
  button.addEventListener('click', () => host.notify(host.lang() === 'ko' ? '안녕하세요!' : 'Hello!'));
  host.slots.topBar.appendChild(button);
  const stopLang = host.onLangChange(() => {
    button.textContent = label();
  });
  return () => {
    stopLang();
    button.remove();
  };
}
