"use client";

import { useEffect, useRef } from "react";

// The native top layer keeps focus inside the dialog and restores its opener.
export function DetectorDialog({children, onClose, label, busy = false, panel = false}) {
  const ref = useRef(null);
  const pointerOutside = useRef(false);
  useEffect(() => {
    const el = ref.current;
    el.showModal();
    return () => el.close();
  }, []);
  return <dialog ref={ref} className={"detector-dialog" + (panel ? " panel-dialog" : "")}
    aria-label={label} aria-busy={busy}
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}
    onPointerDown={event => { pointerOutside.current = event.target === ref.current; }}
    onClick={event => {
      if (!busy && pointerOutside.current && event.target === ref.current) onClose();
      pointerOutside.current = false;
    }}>
    {children}
  </dialog>;
}
