import logo from '../assets/logo-192.png';
import { useT } from '../i18n/useT.ts';

/** The drop spot as shown in the preview (no remove button there). */
export function DropSpotMark() {
  const tr = useT();
  return (
    <div className="mtl-drop-spot not-prose" contentEditable={false}>
      <span className="mtl-drop-spot__face">
        <img src={logo} alt="" draggable={false} />
      </span>
      <span className="mtl-drop-spot__bubble">{tr.dropSpotBubble}</span>
      <span className="mtl-drop-spot__line" />
    </div>
  );
}
