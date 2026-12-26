import { theme as t } from './theme';
import { usePush } from './usePush';
import { PUSH_LISTS, toggleList } from './pushLogic.js';

// Notification switch for the EQ / CORP lists, shown in the news header to
// whoever can see those lists (admins — News renders this only when list tabs
// exist). Off -> one button. On -> a chip per list (tap to mute/unmute that
// list on THIS device) and a way to turn everything off.
const chip = (active) => ({
  padding: '5px 10px',
  borderRadius: 999,
  fontSize: 12,
  fontFamily: 'Heebo, sans-serif',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
  border: `1px solid ${active ? t.acc : t.bd}`,
  background: active ? t.accSoft : 'transparent',
  color: active ? t.acc : t.mut,
});
const note = { fontSize: 12, color: t.mut };

export default function PushControl() {
  const { status, lists, error, enable, disable, saveLists } = usePush();

  if (status === 'loading' || status === 'unsupported') return null;
  if (status === 'ios-install') return <div style={note}>להתראות באייפון: התקן את GOLD למסך הבית</div>;
  if (status === 'denied') return <div style={note}>ההתראות חסומות בהגדרות הדפדפן</div>;

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
      {status === 'on' ? (
        <>
          <span style={note}>התראות:</span>
          {PUSH_LISTS.map(([key, label]) => (
            <button
              key={key}
              onClick={() => saveLists(toggleList(lists, key))}
              aria-pressed={lists.includes(key)}
              style={chip(lists.includes(key))}
            >
              {label}
            </button>
          ))}
          <button onClick={disable} style={chip(false)}>
            כבה
          </button>
        </>
      ) : (
        <button onClick={enable} disabled={status === 'busy'} style={chip(false)}>
          {status === 'busy' ? 'מפעיל…' : 'הפעל התראות'}
        </button>
      )}
      {error && <span style={{ ...note, color: t.acc }}>{error}</span>}
    </div>
  );
}
