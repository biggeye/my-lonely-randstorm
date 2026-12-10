"use strict";

// Half-open millisecond range [startTs, endTs).
// forward:  startTs, startTs + 1, ... endTs - 1
// backward: endTs - 1, endTs - 2, ... startTs
// anchorTs, when set, must equal that first timestamp.

function resolveScanWindow(config) {
  const direction =
    config.direction == null || config.direction === "" ? "forward" : config.direction;
  if (direction !== "forward" && direction !== "backward") {
    throw new Error(
      `direction must be "forward" or "backward" (got ${JSON.stringify(config.direction)})`
    );
  }

  const startTs = config.startTs;
  const endTs = config.endTs;
  if (!Number.isInteger(startTs) || !Number.isInteger(endTs)) {
    throw new Error("startTs and endTs must be integer Unix milliseconds");
  }
  if (endTs <= startTs) {
    throw new Error(
      `startTs (${startTs}) must be less than endTs (${endTs}). ` +
        "Timestamps are the half-open range [startTs, endTs). " +
        'direction "backward" scans that range from endTs - 1 down to startTs; the anchor is endTs - 1.'
    );
  }

  const anchorTs = direction === "backward" ? endTs - 1 : startTs;
  if (config.anchorTs != null && config.anchorTs !== "") {
    if (!Number.isInteger(config.anchorTs)) {
      throw new Error("anchorTs must be an integer Unix millisecond timestamp");
    }
    if (config.anchorTs !== anchorTs) {
      throw new Error(
        `anchorTs (${config.anchorTs}) must equal the first timestamp scanned (${anchorTs}) for direction "${direction}".`
      );
    }
  }

  return {
    direction,
    startTs,
    endTs,
    anchorTs,
    windowMs: endTs - startTs,
  };
}

function timestampAt(scan, tsIdx) {
  if (scan.direction === "backward") {
    return scan.endTs - 1 - tsIdx;
  }
  return scan.startTs + tsIdx;
}

module.exports = { resolveScanWindow, timestampAt };
