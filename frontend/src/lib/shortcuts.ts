const isMac = navigator.platform.includes("Mac");

/** Modifier labels for tooltips and the shortcut list. */
export const mod = isMac ? "\u2318" : "Ctrl+";
export const shift = isMac ? "\u21E7" : "Shift+";
export const modClick = isMac ? "\u2318-click" : "Ctrl+click";
