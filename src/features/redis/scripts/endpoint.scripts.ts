// Atomic Redis operations. Keep policy decisions in the TypeScript services.

export const reserveEndpoint = `local clock = redis.call('TIME'); local now = tonumber(clock[1])*1000 + tonumber(clock[2])/1000;
                 local rate = tonumber(ARGV[1]); local burst = tonumber(ARGV[2]);
                 local blocked = tonumber(redis.call('HGET',KEYS[1],'blocked') or '0');
                 if blocked > now then return math.ceil(blocked-now) end
                 if rate == 0 then return 0 end
                 local tokens = math.min(burst,tonumber(redis.call('HGET',KEYS[1],'tokens') or burst));
                 local stamp = tonumber(redis.call('HGET',KEYS[1],'stamp') or now);
                 tokens = math.min(burst,tokens + math.max(0,now-stamp)*rate/1000);
                 local delay = 0;
                 if tokens >= 1 then tokens = tokens-1 else delay = math.ceil((1-tokens)*1000/rate) end
                 redis.call('HSET',KEYS[1],'tokens',tokens,'stamp',now);
                 redis.call('PEXPIRE',KEYS[1],math.max(60000,math.ceil(burst*1000/rate)+1000));
                 return delay`;

export const cooldownEndpoint = `local clock = redis.call('TIME'); local now = tonumber(clock[1])*1000 + tonumber(clock[2])/1000;
             local blocked = math.max(now+tonumber(ARGV[1]),tonumber(redis.call('HGET',KEYS[1],'blocked') or '0'));
             redis.call('HSET',KEYS[1],'blocked',blocked,'tokens',0,'stamp',blocked);
             redis.call('PEXPIRE',KEYS[1],math.ceil(blocked-now)+math.max(60000,tonumber(ARGV[2])));
             return 1`;
