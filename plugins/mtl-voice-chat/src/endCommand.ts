const COMMANDS = new Set(['대화 끝', '대화끝', '대화 종료', '대화종료', 'end chat', 'stop chat']);

export function isEndCommand(text: string): boolean {
  const t = text
    .toLowerCase()
    .replace(/[\s.,!?。…~！？．，、"'“”‘’]+$/u, '')
    .replace(/^[\s.,!?。…~！？．，、"'“”‘’]+/u, '')
    .replace(/\s+/g, ' ');
  return COMMANDS.has(t);
}
