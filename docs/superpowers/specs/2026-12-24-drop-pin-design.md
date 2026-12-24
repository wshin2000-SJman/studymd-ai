# Drop pin always on screen, chat buttons that stay visible (short design, 2026-12-24)

**Why.** The user tried v1.0.7 for real and found three problems:
- Scrap and copy buttons scroll away with long answers.
- The "넣을 자리" (drop spot) is the app's core feature, but it is hidden behind a toolbar button in the middle of the toolbar.
- The pin only exists after pressing that button.

**Goals**
1. The pin shows in both the editor and the preview the moment a note opens.
   - With no marker line in the file, a virtual pin is drawn at the end of the note. Opening a note never changes the file.
2. The pin can be dragged in the editor and in the preview.
   - Dropping writes the marker line `<!-- mtl-drop-spot -->` at the new place, as an ordinary edit that can be undone and that autosaves.
   - In the preview, the pin lands between blocks, never inside a list, table or code block. The existing `placeDropSpotChanges` slot rules apply.
3. In the pin, ✕ "넣을 자리 지우기" becomes "맨 끝으로 되돌리기" (it removes the marker line, so the pin is virtual at the end again).
4. The toolbar "넣을 자리" button moves to the far left of the toolbar. It still moves the pin to the cursor.
5. Inserting text is unchanged: at the marker, or at the end when there is no marker, which is exactly where the virtual pin sits. The follow-up modal always offers "넣을 자리에 넣기".
6. The chat answer buttons stay visible while their answer is on screen. This covers both rows:
   - 전체 스크랩 / 부분 스크랩 / 복사
   - the clip mode's 넣을 자리에 넣기 / 취소 + count

   Each row sticks to the bottom of the chat scroll area while its message is visible (CSS sticky inside the message).

**Non-goals.** No change to the file format, to how text is inserted, or to the server.

**Anti-goals**
- Opening or just viewing a note modifies it.
- Dragging the pin into the middle of a list, table, fence or `$$` block.
- The pin covers text you're reading.

**Approaches**
- Virtual pin plus a marker on drop (chosen). It keeps the v1.0.7 "opening never writes" rule, and a moved pin travels with the file.
- Always write a marker on open. Rejected: every opened note would become modified.
- Keep pin positions in app state only. Rejected: positions would be lost on another computer.

**Left to the builder**
- How to drag: pointer events, not HTML5 drag-and-drop.
- The drop preview line while dragging.
- Hiding the pin when there is no note or the note is read-only.
- Styling within the existing `.mtl-drop-spot` look.
