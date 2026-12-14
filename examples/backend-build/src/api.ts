import {gzipSync, strToU8} from 'fflate';

export default {
  'POST /estimate': ({body}: {body?: {text?: unknown}}) => {
    const text = body?.text;
    if (typeof text !== 'string' || text.length > 10000) return {success: false, message: 'Enter up to 10,000 characters.'};
    const input = strToU8(text);
    // Set a stable gzip header so equal inputs produce equal output.
    return {success: true, inputBytes: input.byteLength, gzipBytes: gzipSync(input, {mtime: 0}).byteLength};
  },
};
