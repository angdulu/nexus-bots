import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const liveViewUrl = z.string().regex(
  /^http:\/\/100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:\d{1,2}|1\d{2}|2[0-4]\d|25[0-5])\.(?:\d{1,2}|1\d{2}|2[0-4]\d|25[0-5]):6080\/vnc\.html\?autoconnect=true&resize=scale$/,
);

export const browserLiveViewRpc = defineRpc({
  name: "browser.live-view",
  input: z.strictObject({}),
  output: z.union([z.object({ url: liveViewUrl }), z.object({ error: z.string() })]),
});
