// Atomic Redis operations. Keep policy decisions in the TypeScript services.

export const enqueueReceipt = `local old = redis.call('GET',KEYS[1]); if old then return old end
                 if redis.call('ZCARD',KEYS[2]) >= tonumber(ARGV[1]) then return false end
                 redis.call('SET',KEYS[1],ARGV[2],'EX',ARGV[3]);
                 redis.call('ZADD',KEYS[2],ARGV[4],ARGV[5]); return ARGV[2]`;
