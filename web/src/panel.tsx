import { useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { getView, setView, subscribe, DEFAULTS, LIMITS, PRESETS, type View } from './view';
import { Slider, GlidePill, IconSwap, HoldButton } from './ui';

type NumKey = keyof typeof LIMITS;
type BoolKey = 'disk' | 'redshift' | 'beaming' | 'uniform' | 'stars' | 'gas' | 'motion';

// one labeled slider tied to a number in the view, shows its value with units. dragging it updates the view live
function SliderRow({ k, label, step, unit, fmt, view, disabled }: { k: NumKey; label: string; step: number; unit: string; fmt?: (x: number) => string; view: View; disabled?: boolean }) {
  const [min, max] = LIMITS[k];
  // the number as shown, reused for the spoken value so screen readers hear the same thing
  const shown = fmt ? fmt(view[k]) : String(view[k]);
  return (
    <div className={disabled ? 'row off' : 'row'}>
      <span className="name">{label}</span>
      <span className="value">{shown}{unit}</span>
      {/* the rubber band slider, every move sets the view so the render follows the finger */}
      <Slider className="slider" label={label} valueText={shown + unit} value={view[k]} min={min} max={max} step={step} disabled={disabled} onChange={(v) => setView({ [k]: v })} />
    </div>
  );
}

// one on/off switch tied to a true/false setting in the view, with a short gray hint under it
function Toggle({ k, label, hint, view, disabled }: { k: BoolKey; label: string; hint?: string; view: View; disabled?: boolean }) {
  // the hint is read out as a description, so the switch's name stays just the label
  const hintId = hint ? `${k}-hint` : undefined;
  return (
    <label className={disabled ? 'toggle off' : 'toggle'}>
      <input type="checkbox" checked={view[k]} disabled={disabled} aria-describedby={hintId} onChange={(e) => setView({ [k]: e.target.checked })} />
      <span>{label}</span>
      {hint && <span className="hint" id={hintId} aria-hidden="true">{hint}</span>}
    </label>
  );
}

// true when every setting a preset sets matches the view, so its button can light up
const matches = (preset: Partial<View>, view: View) => Object.entries(preset).every(([k, v]) => view[k as keyof View] === v);

// rounds slider readouts so they don't show a pile of decimals
const one = (x: number) => x.toFixed(1);
const signed = (x: number) => (x > 0 ? '+' : '') + x.toFixed(1);

// the whole control panel: presets, camera, disk and look and quality
function Panel() {
  // re-renders whenever the view changes, from here, the mouse or a preset
  const view = useSyncExternalStore(subscribe, getView);
  // on phones the panel is a sheet that starts closed so the black hole gets the whole screen
  const [open, setOpen] = useState(() => !matchMedia('(max-width: 700px)').matches);
  // the preset row, the glide pill slides inside it
  const presetRow = useRef<HTMLDivElement>(null);
  // the name of the preset the view matches right now, null when none does
  const litPreset = Object.entries(PRESETS).find(([, preset]) => matches(preset, view))?.[0] ?? null;
  const noDisk = !view.disk;

  return (
    <aside className={open ? 'panel open' : 'panel'} aria-label="Controls">
      <div className="bar">
        <button className="handle" aria-expanded={open} onClick={() => setOpen(!open)}>
          Controls
          {/* little arrow that flips when the panel opens, the swap cross fades between the two */}
          <IconSwap swapKey={open ? 'open' : 'closed'}>
            <svg viewBox="0 0 12 12" aria-hidden="true" style={{ transform: open ? 'rotate(180deg)' : undefined }}><path d="M2 4.5l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </IconSwap>
        </button>
        {/* puts the camera, disk and look back to how the page opens, keeps the quality sliders since those are about the gpu. hold so a stray tap can't wipe the view */}
        <HoldButton className="reset" label="Hold to reset the view" fillColor="color-mix(in srgb, var(--ui-accent) 25%, transparent)" onConfirm={() => setView({ ...DEFAULTS, steps: view.steps, quality: view.quality })}>Reset</HoldButton>
      </div>

      <div className="body">
        <section>
          <h2>Presets</h2>
          {/* the lit preset gets a pill that slides over from the last one picked */}
          <div className="presets" ref={presetRow}>
            <GlidePill hostRef={presetRow} activeKey={litPreset} />
            {Object.entries(PRESETS).map(([name, preset]) => (
              <button key={name} aria-pressed={matches(preset, view)} onClick={() => setView(preset)}>{name}</button>
            ))}
          </div>
        </section>

        <section>
          <h2>Camera</h2>
          <SliderRow k="r" label="Distance" step={0.1} unit=" M" fmt={one} view={view} />
          <SliderRow k="elev" label="Above the disk" step={0.1} unit="°" fmt={one} view={view} />
          <SliderRow k="azim" label="Around the hole" step={1} unit="°" fmt={(x) => x.toFixed(0)} view={view} />
          <SliderRow k="fov" label="Field of view" step={1} unit="°" fmt={(x) => x.toFixed(0)} view={view} />
        </section>

        <section>
          <h2>Black hole</h2>
          <SliderRow k="spin" label="Spin" step={0.01} unit="" fmt={(x) => x.toFixed(2)} view={view} />
          <p className="note">0 is still, 0.99 is close to the fastest a black hole can spin. The disk orbits the same way it spins</p>
        </section>

        <section>
          <h2>Disk</h2>
          <Toggle k="disk" label="Accretion disk" view={view} />
          <SliderRow k="outer" label="Outer edge" step={1} unit=" M" fmt={(x) => x.toFixed(0)} view={view} disabled={noDisk} />
          <SliderRow k="temp" label="Hottest ring" step={100} unit=" K" fmt={(x) => x.toFixed(0)} view={view} disabled={noDisk} />
          <Toggle k="redshift" label="Gravitational redshift" hint="light loses energy climbing out of the hole" view={view} disabled={noDisk} />
          <Toggle k="beaming" label="Doppler beaming" hint="the side spinning toward you gets brighter" view={view} disabled={noDisk} />
          <Toggle k="uniform" label="One temperature everywhere" hint="the look the Interstellar team used" view={view} disabled={noDisk} />
        </section>

        <section>
          <h2>Look</h2>
          <Toggle k="gas" label="Cinematic look" hint="glowing gas, sharp stars, a soft glow and a film curve. off shows the smooth disk the CPU tracer is checked against" view={view} />
          <Toggle k="motion" label="Gas in orbit" hint="inner rings lap the outer ones, on GPUs fast enough to keep up" view={view} disabled={noDisk || !view.gas} />
          <SliderRow k="exposure" label="Disk brightness" step={0.1} unit=" stops" fmt={signed} view={view} />
          <Toggle k="stars" label="Starfield" hint="off shows a checkerboard sky" view={view} />
        </section>

        <section>
          <h2>Quality</h2>
          <SliderRow k="steps" label="Max steps per ray" step={100} unit="" fmt={(x) => x.toFixed(0)} view={view} />
          <SliderRow k="quality" label="Resolution" step={0.25} unit="%" fmt={(x) => (x * 100).toFixed(0)} view={view} />
        </section>
      </div>
    </aside>
  );
}

// puts the panel on the page
export function mountPanel(el: HTMLElement) {
  createRoot(el).render(<Panel />);
}
