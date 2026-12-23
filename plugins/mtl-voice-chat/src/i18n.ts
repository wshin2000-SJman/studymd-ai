export type Lang = 'ko' | 'en';

const S = {
  ko: {
    title: '음성 대화',
    titleFile: '음성대화',
    folder: '음성대화',
    me: '나',
    ai: 'AI',
    cut: ' (중간에 끊음)',
    summary: '요약 정리',
    summaryFailed: '요약을 만들지 못했습니다.',
    noteMoved: '노트가 다른 곳에서 바뀌어 새 노트에 이어서 저장합니다.',
    unsupported: '이 브라우저에서는 음성 대화를 쓸 수 없습니다.',
  },
  en: {
    title: 'Voice chat',
    titleFile: 'VoiceChat',
    folder: 'VoiceLogs',
    me: 'Me',
    ai: 'AI',
    cut: ' (cut off)',
    summary: 'Summary',
    summaryFailed: "Couldn't make the summary.",
    noteMoved: 'The note was changed elsewhere, so the chat continues in a new note.',
    unsupported: "Voice chat doesn't work in this browser.",
  },
} as const;

export type StrKey = keyof (typeof S)['ko'];

export function str(lang: Lang, key: StrKey): string {
  return S[lang][key];
}
