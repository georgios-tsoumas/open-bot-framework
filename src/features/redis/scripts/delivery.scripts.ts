// Atomic Redis operations. Keep policy decisions in the TypeScript services.

export const claimAttempt = `if redis.call('GET',KEYS[3]) ~= ARGV[1] then return -1 end
                     local state=redis.call('GET',KEYS[1]);
                     if state and state~='started' and state~='retrying' then return 0 end
                     local count=tonumber(redis.call('HGET',KEYS[2],'attempts') or '0');
                     if count >= tonumber(ARGV[4]) then return 0 end
                     count=count+1;
                     redis.call('HSET',KEYS[2],'attempts',count,'nextAttemptAt',ARGV[3],'outcome','uncertain');
                     redis.call('EXPIRE',KEYS[2],ARGV[2]);
                     redis.call('SET',KEYS[1],'started','EX',ARGV[2]); return count`;

export const recordAttemptOutcome = `if redis.call('GET',KEYS[3]) ~= ARGV[5] then return 0 end
-- Optional activities have no callback deadline. Record successful POSTs
-- separately so retries of the receipt write cannot duplicate evidence.
if ARGV[11] and ARGV[11]~='' and ARGV[4]=='acknowledged' and redis.call('GET',KEYS[1])=='started' then
  local raw=redis.call('GET',ARGV[11])
  if raw then
    local m=cjson.decode(raw)
    if m.optional and m.operator then
      local signals=m.base..(m.capacitor and ':capacitor-signals' or ':operator-signals')
      redis.call('HINCRBY',signals,'acked',1)
      local t=redis.call('TIME')
      local epoch=math.floor((tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000))/m.windowMs)
      local sample=m.base..':signal:'..epoch
      redis.call('HINCRBY',sample,'acked',1)
      redis.call('PEXPIRE',sample,m.windowMs*32)
      if m.started>tonumber(redis.call('HGET',signals,'latestAckStarted') or '0') then
        redis.call('HSET',signals,'latestAckStarted',m.started)
      end
      redis.call('PEXPIRE',signals,m.ttl)
    end
    if m.optional then redis.call('DEL',ARGV[11]) end
  end
end
-- Attach the fuse to the first atomic receipt write. A repeated write after a lost
-- Redis response must not re-trip the same attempt. An ACK can arrive after a reply.
if ARGV[6] and ARGV[6]~='' and redis.call('GET',KEYS[1])=='started' then
  local fuse=ARGV[6]..':fuse'
  if ARGV[8]=='1' then
    local t=redis.call('TIME')
    local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
    if redis.call('HEXISTS',fuse,'trip')==1 then
      -- A new fault during protection restarts the existing clean period.
      redis.call('HSET',fuse,'last',now)
    else
      -- Share one rolling (now - window, now] across the bot's workers.
      -- The attempt number separates failed retries of the same job.
      local faults=fuse..':faults'
      local window=tonumber(ARGV[10])
      local member=KEYS[1]..':'..(redis.call('HGET',KEYS[2],'attempts') or '1')
      redis.call('ZREMRANGEBYSCORE',faults,'-inf',now-window)
      redis.call('ZADD',faults,now,member)
      if redis.call('ZCARD',faults)>tonumber(ARGV[9]) then
        redis.call('HSET',fuse,'trip',ARGV[5]..':'..t[1]..':'..t[2],'last',now)
        redis.call('DEL',faults)
      else
        redis.call('PEXPIRE',faults,window)
      end
    end
  elseif ARGV[4]=='acknowledged' and ARGV[7]~='' and redis.call('HGET',fuse,'trip')==ARGV[7] then
    redis.call('HSET',fuse,'ack',1)
  end
end
                             redis.call('SET',KEYS[1],ARGV[1],'EX',ARGV[2]);
                             redis.call('HSET',KEYS[2],'nextAttemptAt',ARGV[3],'outcome',ARGV[4]);
                             redis.call('EXPIRE',KEYS[2],ARGV[2]); return 1`;

export const releaseOwner =
    "if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0";

export const finalizeDelivery = `local attempt = redis.call('GET',KEYS[1]); local state = ARGV[1];
             if attempt == 'acknowledged' or attempt == 'rejected' then state = attempt end
             local prior = redis.call('GET',KEYS[2]);
             redis.call('SET',KEYS[2],cjson.encode({state=state,updatedAt=tonumber(ARGV[2])}),'EX',ARGV[3]);
             redis.call('ZREM',KEYS[3],ARGV[4]);
             redis.call('PUBLISH',ARGV[6],ARGV[5]); return {state, prior or ''}`;
