/** localStorage key of the chat panel's "현재 노트 내용 참고" checkbox ('0' = off). */
export const INCLUDE_NOTE_KEY = 'studymd_chat_include_note';

/** Whether the current note goes along with chat messages (default on). */
export function loadIncludeNote(): boolean {
  try {
    return localStorage.getItem(INCLUDE_NOTE_KEY) !== '0';
  } catch {
    return true;
  }
}
