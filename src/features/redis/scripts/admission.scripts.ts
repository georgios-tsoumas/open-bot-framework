// Atomic Redis operations. Keep policy decisions in the TypeScript services.

export const enqueueReceipt = `local old = redis.call('GET',KEYS[1]); if old then return old end
                 if redis.call('ZCARD',KEYS[2]) >= tonumber(ARGV[1]) then return false end
                 redis.call('SET',KEYS[1],ARGV[2],'EX',ARGV[3]);
                 redis.call('ZADD',KEYS[2],ARGV[4],ARGV[5]);
                 if ARGV[6] and ARGV[6]~='' then
                   local t=redis.call('TIME'); local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
                   local record=cjson.decode(ARGV[2]); local base=ARGV[6]
                   redis.call('ZREMRANGEBYSCORE',base..':operator-demand','-inf',now-1000)
                   redis.call('ZADD',base..':operator-demand',now,record.data.activity.id)
                   redis.call('PEXPIRE',base..':operator-demand',10000)
                   redis.call('ZADD',base..':operator-queued',ARGV[4],record.data.activity.id)
                   redis.call('EXPIRE',base..':operator-queued',ARGV[3])
                 end
                 return ARGV[2]`;
