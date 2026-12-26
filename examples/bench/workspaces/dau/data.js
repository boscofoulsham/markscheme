export const users = {
  u1: "ana@post.example", u2: "ben@post.example", u3: "cas@post.example", u4: "dee@ourapp.example",
  u5: "eli@post.example", u6: "fay@post.example", u7: "gus@post.example", u8: "ana@post.example",
  u9: "hal@post.example", u10: "ivy@post.example", u11: "cas@post.example",
};
export const merges = { u8: "u1", u11: "u3" };
// Times carry their own offset: some phones send local time, the servers send UTC (Z).
export const events = [
  { user: "u1", type: "open", at: "2027-03-27T23:40:00Z" },
  { user: "u2", type: "edit", at: "2027-03-28T00:20:00Z" },
  { user: "u4", type: "open", at: "2027-03-28T09:00:00Z" },
  { user: "u3", type: "open", at: "2027-03-28T12:15:00+01:00" },
  { user: "u5", type: "push_received", at: "2027-03-28T13:00:00Z" },
  { user: "u11", type: "edit", at: "2027-03-28T18:30:00Z" },
  { user: "u6", type: "open", at: "2027-03-28T23:30:00Z" },
  { user: "u8", type: "open", at: "2027-03-28T22:50:00Z" },
  { user: "u1", type: "edit", at: "2027-03-29T07:10:00+01:00" },
  { user: "u7", type: "open", at: "2027-03-29T00:30:00+02:00" },
  { user: "u9", type: "edit", at: "2027-03-29T15:00:00Z" },
  { user: "u10", type: "open", at: "2027-03-29T23:05:00Z" },
  { user: "u2", type: "push_received", at: "2027-03-29T10:00:00Z" },
  { user: "u5", type: "open", at: "2027-03-30T00:45:00+02:00" },
  { user: "u3", type: "edit", at: "2027-03-30T11:00:00Z" },
  { user: "u11", type: "open", at: "2027-03-30T16:00:00Z" },
  { user: "u4", type: "edit", at: "2027-03-30T17:00:00Z" },
  { user: "u6", type: "open", at: "2027-03-30T23:00:00Z" },
];
