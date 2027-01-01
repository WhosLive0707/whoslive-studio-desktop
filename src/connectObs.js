/** The one outside program a Studio page may open: OBS, for Connect OBS. */
export const opensObs = (url) => /^whoslive-obs:\/\/open\?site=(live|beta)$/.test(url ?? "");
