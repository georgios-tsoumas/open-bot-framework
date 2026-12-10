/** Record rate changes at the winning atomic write, including immediate failures.
 * Bounded, numeric metadata only; never activities, endpoints or credentials. */
export const adaptiveDecision = `
local function recordDecision(modelKey,before,after)
  if not string.match(modelKey,':model$') then return end
  if type(before)=='string' then
    local ok,value=pcall(cjson.decode,before); if not ok then return end; before=value
  end
  if type(after)=='string' then
    local ok,value=pcall(cjson.decode,after); if not ok then return end; after=value
  end
  if type(before)~='table' or type(after)~='table' or type(before.rate)~='number' or type(after.rate)~='number' then return end
  if before.rate==after.rate then return end
  local t=redis.call('TIME'); local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
  local key=string.gsub(modelKey,':model$',':decisions')
  local g=after.guard or {}; local r=after.recovery or {}
  local event={at=now,from=before.rate,to=after.rate,reason=after.reason,
    pending=g.pending,expectedSlow=r.expectedSlowPending,observedSlow=r.observedSlowPending,
    keepFraction=r.pressureKeepFraction,drainRequired=r.drainRequired}
  redis.call('XADD',key,'MAXLEN',300,'*','data',cjson.encode(event))
  redis.call('PEXPIRE',key,3600000)
end
`;
