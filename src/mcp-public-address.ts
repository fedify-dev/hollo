import { lookup } from "node:dns";
import type { LookupFunction } from "node:net";

import {
  isValidPublicIPv4Address,
  isValidPublicIPv6Address,
} from "@fedify/vocab-runtime";

// Give the socket the addresses validated by this very lookup. A separate
// preflight DNS lookup followed by an ordinary connection could disagree.
export const lookupMcpPublicAddress: LookupFunction = (
  hostname,
  options,
  callback,
) => {
  lookup(hostname, { all: true }, (error, addresses) => {
    if (error != null) return callback(error, "", 0);
    const first = addresses[0];
    if (
      first == null ||
      !addresses.every(({ address, family }) =>
        family === 4
          ? isValidPublicIPv4Address(address)
          : family === 6 && isValidPublicIPv6Address(address),
      )
    ) {
      return callback(new Error("Non-public destination"), "", 0);
    }
    if (options.all) callback(null, addresses);
    else {
      const selected =
        addresses.find(({ family }) => options.family === family) ?? first;
      callback(null, selected.address, selected.family);
    }
  });
};
