import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import Redis from 'ioredis';
import { activityStreamKey } from '../directline/conversation-stream.types';
import { ErrorBoundaryOptions, learnErrorBoundary } from './error-boundary-policy';
import { AdaptiveModel, initialModel, learnReplySurface, ReplyObservation } from './adaptive-policy';
import { guardReplyPressure, ReplyPressureObservation } from './reply-pressure-policy';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const clock = `local t=redis.call('TIME'); local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000);`;
const integer = (config: ConfigService, name: string, fallback: number, min: number, max: number) => {
    const value = Number(config.get(name) ?? fallback);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
    return value;
};
// All terminal outcomes update the cohort once, including missing actual replies.
const finish = `
local function finish(marker,key,outcome,latency)
  local raw=redis.call('GET',marker.cohort)
  if raw then
    local c=cjson.decode(raw); c.done=c.done+1
    if outcome=='ok' then
      c.ok=c.ok+1; c.latencySum=c.latencySum+latency
      if marker.guard then
        c.latencyBins=c.latencyBins or {}; local bin=tostring(math.max(1,math.min(128,math.ceil(latency/250))))
        c.latencyBins[bin]=(c.latencyBins[bin] or 0)+1
      end
    elseif outcome=='skipped' then c.skipped=c.skipped+1
    else c.failed=c.failed+1 end
    redis.call('SET',marker.cohort,cjson.encode(c),'PX',marker.ttl)
  end
  if marker.guard and outcome=='ok' then
    local t=redis.call('TIME'); local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
    local sk=marker.base..':signal:'..math.floor(now/marker.windowMs)
    redis.call('HINCRBY',sk,'ok',1)
    redis.call('HINCRBY',sk,'b'..math.max(1,math.min(128,math.ceil(latency/250))),1)
    redis.call('PEXPIRE',sk,marker.windowMs*32)
  end
  if marker.generationKey then
    redis.call('HINCRBY',marker.generationKey,outcome,1)
    redis.call('PEXPIRE',marker.generationKey,marker.signalTtl)
  end
  if outcome=='failed' and marker.lossBackoff then
    local rawModel=redis.call('GET',marker.base..':model')
    if rawModel then
      local model=cjson.decode(rawModel)
      local p=model.errorProbe or {generation=0,lastLossGeneration=-1,changedWindow=-1,healthyWindows=0,messages=0,settling=0,retreats=0}
      if marker.generation > p.lastLossGeneration then
        local target=math.max(0.1,math.min(model.rate,marker.allowance*(1-marker.lossBackoff/100)))
        if target < model.rate then
          local t=redis.call('TIME'); local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
          p.lastLossGeneration=marker.generation; p.generation=p.generation+1
          p.changedWindow=math.floor(now/marker.windowMs); p.settling=marker.settlingWindows; p.cooldownUntil=now+marker.windowMs
          p.boundaryRate=marker.allowance; p.lossWindow=marker.window; p.healthyWindows=0; p.messages=0; p.lastHealthyWindow=nil
          p.retreats=p.retreats+1; model.errorProbe=p; model.rate=target; model.operatingRate=math.min(model.operatingRate or target,target); model.reason='failed-reply-backoff'
          if model.guard then
            model.guard.lastCutAt=now; model.guard.holdUntil=now+math.max(6000,marker.windowMs*3)
            model.guard.warningWindows=0; model.guard.unusedWindows=0; model.guard.growthAllowed=false
          end
          if model.recovery then
            local r=model.recovery
            r.verifiedRate=math.min(r.verifiedRate,target); r.anchorRate=math.min(r.anchorRate,target)
            r.verifiedReplyMs=0
            r.invalidatedWindow=p.changedWindow; r.candidateWindows=0; r.healthyWindows=0; r.lastEvidenceOk=0; r.mode='hold'
          end
          redis.call('SET',marker.base..':model',cjson.encode(model),'PX',marker.ttl)
        end
      end
    end
  end
  redis.call('ZREM',marker.base..':pending',key)
  redis.call('HDEL',marker.correlation,marker.activity)
  redis.call('DEL',key)
end
`;
export interface AdaptiveDispatch {
    botConnectionId?: string;
    endpoint: string;
    conversationId: string;
    activity: { id?: string; type?: string };
}

/** Shared per-bot-connection learner. Existing Redis connections only; HTTP ACK
 * and Kafka completion never stand in for an actual bot reply. Opt-in until the
 * locally measured controller is reviewed for production. */
export class AdaptiveDelivery {
    readonly enabled: boolean;
    readonly strategy: 'errors' | 'latency';
    readonly errorOptions: ErrorBoundaryOptions;
    readonly guardEnabled: boolean;
    readonly slowReplyGraceMs: number;
    readonly capacityTtlMs: number;
    readonly initialRate: number;
    readonly windowMs: number;
    readonly replyTimeoutMs: number;
    readonly maxPending: number;
    readonly retentionMs: number;
    private readonly root: string;
    private readonly summaries = new Map<string, AdaptiveModel>();
    private ticking = false;
    private registryOffset = 0;

    constructor(
        private readonly redis: Redis,
        config: ConfigService,
        prefix: string
    ) {
        this.enabled = String(config.get('BOT_ADAPTIVE_ENABLED') ?? 'false') === 'true';
        const strategy = String(config.get('BOT_ADAPTIVE_STRATEGY') ?? 'errors');
        if (strategy !== 'errors' && strategy !== 'latency') throw new Error('Invalid BOT_ADAPTIVE_STRATEGY');
        this.strategy = strategy;
        this.errorOptions = {
            growthPercent: integer(config, 'BOT_ADAPTIVE_GROWTH_PERCENT', 25, 1, 100),
            boundaryGrowthPercent: integer(config, 'BOT_ADAPTIVE_BOUNDARY_GROWTH_PERCENT', 5, 1, 100),
            backoffPercent: integer(config, 'BOT_ADAPTIVE_BACKOFF_PERCENT', 30, 1, 90),
            healthyWindows: integer(config, 'BOT_ADAPTIVE_HEALTHY_WINDOWS', 1, 1, 100),
            minReplies: integer(config, 'BOT_ADAPTIVE_MIN_REPLIES', 8, 1, 100000),
            settlingWindows: integer(config, 'BOT_ADAPTIVE_SETTLING_WINDOWS', 2, 0, 100)
        };
        const guard = String(config.get('BOT_ADAPTIVE_GUARD_ENABLED') ?? 'true');
        if (guard !== 'true' && guard !== 'false') throw new Error('Invalid BOT_ADAPTIVE_GUARD_ENABLED');
        this.guardEnabled = this.enabled && this.strategy === 'errors' && guard === 'true';
        this.slowReplyGraceMs = integer(config, 'BOT_ADAPTIVE_SLOW_REPLY_GRACE_MS', 15000, 1000, 300000);
        this.capacityTtlMs = integer(config, 'BOT_ADAPTIVE_CAPACITY_TTL_MS', 300000, 1000, 86400000);
        this.initialRate = integer(config, 'BOT_ADAPTIVE_INITIAL_RATE', 8, 1, 100000);
        this.windowMs = integer(config, 'BOT_ADAPTIVE_WINDOW_MS', 2000, 100, 60000);
        this.replyTimeoutMs = integer(config, 'BOT_ADAPTIVE_REPLY_TIMEOUT_MS', 30000, 100, 300000);
        this.maxPending = integer(config, 'BOT_ADAPTIVE_MAX_PENDING', 4096, 1, 100000);
        this.retentionMs = integer(config, 'BOT_ADAPTIVE_RETENTION_SECONDS', 86400, 600, 2592000) * 1000;
        this.root = `${prefix}:adaptive:v1`;
    }

    key(data: Pick<AdaptiveDispatch, 'botConnectionId' | 'endpoint'>) {
        const endpoint = new URL(data.endpoint);
        endpoint.hash = '';
        // Endpoint changes start a new model; separate OBF connections do not
        // silently share a policy merely because they use the same endpoint.
        return `${this.root}:bot:${hash(`${data.botConnectionId || 'legacy'}\n${endpoint.href}`)}`;
    }
    private correlation(conversation: string) {
        return `${this.root}:conversation:${hash(conversation)}`;
    }
    private request(data: AdaptiveDispatch) {
        return `${this.key(data)}:request:${hash(data.activity.id!)}`;
    }

    async acquire(data: AdaptiveDispatch, retried = false, deadline = 0): Promise<number> {
        if (!this.enabled || data.activity.type === 'typing') return 0;
        if (!data.activity.id) throw new Error('Adaptive dispatch requires an activity id');
        const base = this.key(data);
        return Number(
            await this.redis.eval(
                `${clock}${finish}
          local existing=redis.call('GET',KEYS[3]); if existing then return 0 end
          -- Expiry can lower the allowance. Process it before reading the model,
          -- so this admission also respects the new generation and settling pause.
          for _,k in ipairs(redis.call('HVALS',KEYS[4])) do
            local value=redis.call('GET',k)
            if value then
              local m=cjson.decode(value)
              if now>=m.deadline then finish(m,k,m.ambiguous and 'skipped' or 'failed',0) end
            end
          end
          local raw=redis.call('GET',KEYS[1]); if not raw then raw=ARGV[1]; redis.call('SET',KEYS[1],raw,'PX',ARGV[5]) end
          local model=cjson.decode(raw)
          redis.call('ZADD',KEYS[6],now,ARGV[2]); redis.call('PEXPIRE',KEYS[6],ARGV[5])
          -- FIFO permits across replicas. Queue entries contain only request keys,
          -- not delivery payloads; Kafka still owns durable delivery and ordering.
          local admission=KEYS[7]; local leases=KEYS[8]
          local expired=redis.call('ZRANGEBYSCORE',leases,'-inf',now,'LIMIT',0,128)
          for _,key in ipairs(expired) do
            redis.call('ZREM',admission,key); redis.call('ZREM',leases,key)
          end
          local deadline=tonumber(ARGV[11]); local lease=now+tonumber(ARGV[12])
          if deadline>0 then
            if now>=deadline then
              redis.call('ZREM',admission,KEYS[3]); redis.call('ZREM',leases,KEYS[3]); return 100
            end
            lease=math.min(lease,deadline)
          end
          if not redis.call('ZSCORE',admission,KEYS[3]) then
            if redis.call('ZCARD',admission)>=tonumber(ARGV[7]) then return 100 end
            local ticket=redis.call('HINCRBY',KEYS[2],'admissionSequence',1)
            redis.call('ZADD',admission,ticket,KEYS[3])
          end
          redis.call('ZADD',leases,lease,KEYS[3])
          redis.call('PEXPIRE',admission,tonumber(ARGV[12])*2)
          redis.call('PEXPIRE',leases,tonumber(ARGV[12])*2)
          redis.call('PEXPIRE',KEYS[2],ARGV[5])
          local head=redis.call('ZRANGE',admission,0,0)[1]
          local headLease=head and tonumber(redis.call('ZSCORE',leases,head))
          if head and (not headLease or headLease<=now) then
            redis.call('ZREM',admission,head); redis.call('ZREM',leases,head); return 1
          end
          if model.errorProbe and model.errorProbe.cooldownUntil and now<model.errorProbe.cooldownUntil then
            return math.max(1,math.ceil(model.errorProbe.cooldownUntil-now))
          end
          if redis.call('ZCARD',ARGV[2]..':pending') >= tonumber(ARGV[7]) then return 100 end
          local stamp=tonumber(redis.call('HGET',KEYS[2],'stamp') or now)
          local tokens=math.min(1,tonumber(redis.call('HGET',KEYS[2],'tokens') or '1')+math.max(0,now-stamp)*model.rate/1000)
          local rank=redis.call('ZRANK',admission,KEYS[3])
          if rank>0 or tokens<1 then
            redis.call('HSET',KEYS[2],'stamp',now,'tokens',tokens)
            redis.call('HINCRBY',KEYS[2],'denied',1); redis.call('PEXPIRE',KEYS[2],ARGV[5])
            return math.max(1,math.min(250,math.ceil((rank+1-tokens)*1000/model.rate)))
          end
          redis.call('ZREM',admission,KEYS[3]); redis.call('ZREM',leases,KEYS[3])
          local denied=tonumber(redis.call('HGET',KEYS[2],'denied') or '0')
          redis.call('HSET',KEYS[2],'stamp',now,'tokens',tokens-1,'denied',0); redis.call('PEXPIRE',KEYS[2],ARGV[5])
          local epoch=math.floor(now/tonumber(ARGV[3])); local cohort=ARGV[2]..':cohort:'..epoch
          if ARGV[13]=='true' then
            local sk=ARGV[2]..':signal:'..epoch
            redis.call('HINCRBY',sk,'sent',1); redis.call('HINCRBY',sk,'demand',denied)
            redis.call('PEXPIRE',sk,tonumber(ARGV[3])*32)
          end
          local cr=redis.call('GET',cohort)
          local c=cr and cjson.decode(cr) or {sent=0,done=0,ok=0,failed=0,skipped=0,latencySum=0,allowanceSum=0,demand=0,window=epoch,windowMs=tonumber(ARGV[3])}
          c.sent=c.sent+1; c.allowanceSum=c.allowanceSum+model.rate; c.demand=c.demand+denied
          redis.call('SET',cohort,cjson.encode(c),'PX',ARGV[5]); redis.call('ZADD',ARGV[2]..':cohorts',epoch,cohort)
          redis.call('PEXPIRE',ARGV[2]..':cohorts',ARGV[5])
          local last=redis.call('XREVRANGE',KEYS[5],'+','-','COUNT',1)
          local baseline=(#last>0) and last[1][1] or '0-0'
          local others=redis.call('HVALS',KEYS[4]); local ambiguous=false
          for _,k in ipairs(others) do
            local value=redis.call('GET',k)
            if value then
              local m=cjson.decode(value)
              if now>m.deadline then finish(m,k,m.ambiguous and 'skipped' or 'failed',0)
              else m.ambiguous=true; ambiguous=true; redis.call('SET',k,cjson.encode(m),'PX',ARGV[5]) end
            end
          end
          local marker={base=ARGV[2],activity=ARGV[6],started=now,deadline=now+tonumber(ARGV[4]),baseline=baseline,cohort=cohort,correlation=KEYS[4],ttl=tonumber(ARGV[5]),ambiguous=ambiguous,retried=ARGV[8]=='true',window=epoch,allowance=model.rate,generation=model.errorProbe and model.errorProbe.generation or 0,windowMs=tonumber(ARGV[3]),settlingWindows=tonumber(ARGV[10])}
          marker.guard=ARGV[13]=='true'
          if marker.guard then
            marker.generationKey=ARGV[2]..':generation:'..marker.generation
            marker.signalTtl=math.max(tonumber(ARGV[3])*32,tonumber(ARGV[4])*2)
            redis.call('HINCRBY',marker.generationKey,'sent',1)
            redis.call('HSETNX',marker.generationKey,'started',now)
            redis.call('PEXPIRE',marker.generationKey,marker.signalTtl)
          end
          if tonumber(ARGV[9])>0 then marker.lossBackoff=tonumber(ARGV[9]) end
          redis.call('SET',KEYS[3],cjson.encode(marker),'PX',ARGV[5])
          redis.call('HSET',KEYS[4],ARGV[6],KEYS[3]); redis.call('PEXPIRE',KEYS[4],ARGV[5])
          redis.call('ZADD',ARGV[2]..':pending',now+tonumber(ARGV[4]),KEYS[3]); redis.call('PEXPIRE',ARGV[2]..':pending',ARGV[5])
          return 0`,
                8,
                `${base}:model`,
                `${base}:budget`,
                this.request(data),
                this.correlation(data.conversationId),
                activityStreamKey(data.conversationId),
                `${this.root}:registry`,
                `${base}:admission`,
                `${base}:admission-leases`,
                JSON.stringify(initialModel(this.initialRate)),
                base,
                this.windowMs,
                this.replyTimeoutMs,
                this.retentionMs,
                data.activity.id,
                this.maxPending,
                String(retried),
                this.strategy === 'errors' ? this.errorOptions.backoffPercent : 0,
                this.errorOptions.settlingWindows,
                deadline,
                2000, // Poll sleep is capped at 250 ms; a disappeared worker cannot strand the head.
                String(this.guardEnabled)
            )
        );
    }

    async observe(conversation: string, watermark: string | undefined, replyToId?: string) {
        if (!this.enabled || !watermark || !/^v2:\d+-\d+$/.test(watermark)) return;
        await this.redis.eval(
            `${clock}${finish}
          local key
          if ARGV[1]~='' then key=redis.call('HGET',KEYS[1],ARGV[1])
          else local all=redis.call('HVALS',KEYS[1]); if #all==1 then key=all[1] end end
          if not key then return 0 end
          local raw=redis.call('GET',key); if not raw then return 0 end
          local marker=cjson.decode(raw)
          local ms,sequence=string.match(ARGV[2],'^(%d+)%-(%d+)$')
          local oldMs,oldSequence=string.match(marker.baseline,'^(%d+)%-(%d+)$')
          if tonumber(ms)<tonumber(oldMs) or (tonumber(ms)==tonumber(oldMs) and tonumber(sequence)<=tonumber(oldSequence)) then return 0 end
          if tonumber(ms)<marker.started then return 0 end
          if tonumber(ms)>marker.deadline then finish(marker,key,'failed',0); return 0 end
          if marker.retried or (ARGV[1]=='' and marker.ambiguous) then finish(marker,key,'skipped',0); return 0 end
          finish(marker,key,'ok',math.max(0,tonumber(ms)-marker.started)); return 1`,
            1,
            this.correlation(conversation),
            replyToId || '',
            watermark.slice(3)
        );
    }

    async fail(data: AdaptiveDispatch, skipped = false) {
        if (!this.enabled || data.activity.type === 'typing') return;
        await this.redis.eval(
            `${finish}
          redis.call('ZREM',KEYS[2],KEYS[1]); redis.call('ZREM',KEYS[3],KEYS[1])
          local raw=redis.call('GET',KEYS[1]); if not raw then return 0 end
          finish(cjson.decode(raw),KEYS[1],ARGV[1],0); return 1`,
            3,
            this.request(data),
            `${this.key(data)}:admission`,
            `${this.key(data)}:admission-leases`,
            skipped ? 'skipped' : 'failed'
        );
    }

    /** Mature complete cohorts only: unfinished replies are neither successes nor
     * failures until their own deadline. CAS commits a learning step once across replicas. */
    async tick() {
        if (!this.enabled || this.ticking) return;
        this.ticking = true;
        try {
            const bases = (await this.redis.eval(
                `${clock}
              redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now-tonumber(ARGV[1]))
              local count=redis.call('ZCARD',KEYS[1]); if count==0 then return {} end
              local first=tonumber(ARGV[2])%count
              return redis.call('ZRANGE',KEYS[1],first,first+63)`,
                1,
                `${this.root}:registry`,
                this.retentionMs,
                this.registryOffset
            )) as string[];
            this.registryOffset += bases.length;
            for (const base of bases) {
                if (this.guardEnabled) await this.guardPressure(base);
                for (let iteration = 0; iteration < 4; iteration++) {
                    const result = (await this.redis.eval(
                        `${clock}${finish}
                      local expired=redis.call('ZRANGEBYSCORE',KEYS[2],'-inf',now,'LIMIT',0,128)
                      for _,key in ipairs(expired) do
                        local raw=redis.call('GET',key)
                        if raw then local m=cjson.decode(raw); finish(m,key,m.ambiguous and 'skipped' or 'failed',0)
                        else redis.call('ZREM',KEYS[2],key) end
                      end
                      local model=redis.call('GET',KEYS[1]); if not model then return {} end
                      local count=redis.call('ZCARD',KEYS[3]); if count==0 then return {model} end
                      local first=0; local last=0
                      if ARGV[2]=='true' then
                        first=(redis.call('HINCRBY',KEYS[4],'cohortScan',64)-64)%count
                        last=math.min(count-1,first+63); redis.call('PEXPIRE',KEYS[4],ARGV[3])
                      end
                      local heads=redis.call('ZRANGE',KEYS[3],first,last)
                      for _,head in ipairs(heads) do
                        local raw=redis.call('GET',head)
                        if not raw then redis.call('ZREM',KEYS[3],head)
                        else
                          local c=cjson.decode(raw)
                          if c.window<math.floor(now/tonumber(ARGV[1])) and c.done==c.sent then
                            return {model,head,raw,tostring(math.floor(now/tonumber(ARGV[1])))}
                          end
                        end
                      end
                      return {model}`,
                        4,
                        `${base}:model`,
                        `${base}:pending`,
                        `${base}:cohorts`,
                        `${base}:budget`,
                        this.windowMs,
                        String(this.guardEnabled),
                        this.retentionMs
                    )) as string[];
                    if (!result.length) break;
                    const model = JSON.parse(result[0]) as AdaptiveModel;
                    this.summaries.set(base.slice(-16), model);
                    if (result.length < 3) break;
                    const observation = {
                        ...(JSON.parse(result[2]) as ReplyObservation),
                        observedWindow: Number(result[3])
                    };
                    const next =
                        this.strategy === 'errors'
                            ? learnErrorBoundary(
                                  this.guardEnabled ? model : { ...model, guard: undefined, recovery: undefined },
                                  observation,
                                  this.errorOptions
                              )
                            : learnReplySurface(model, observation);
                    const won = await this.redis.eval(
                        `
                      if redis.call('GET',KEYS[1])~=ARGV[1] or redis.call('GET',KEYS[2])~=ARGV[2] then return 0 end
                      redis.call('SET',KEYS[1],ARGV[3],'PX',ARGV[4]); redis.call('DEL',KEYS[2]); redis.call('ZREM',KEYS[3],KEYS[2]); return 1`,
                        3,
                        `${base}:model`,
                        result[1],
                        `${base}:cohorts`,
                        result[0],
                        result[2],
                        JSON.stringify(next),
                        this.retentionMs
                    );
                    if (won) this.summaries.set(base.slice(-16), next);
                }
            }
            while (this.summaries.size > 256) this.summaries.delete([...this.summaries.keys()][0]);
        } finally {
            this.ticking = false;
        }
    }
    private async guardPressure(base: string) {
        const result = (await this.redis.eval(
            `${clock}
          local raw=redis.call('GET',KEYS[1]); if not raw then return {} end
          local model=cjson.decode(raw); local windowMs=tonumber(ARGV[1]); local epoch=math.floor(now/windowMs)
          if model.guard and model.guard.lastWindow>=epoch then return {} end
          local o={window=epoch,now=now,windowMs=windowMs,sent=0,ok=0,demand=0,bins={}}
          for offset=1,3 do
            local pairs=redis.call('HGETALL',ARGV[3]..':signal:'..(epoch-offset))
            for i=1,#pairs,2 do
              local k=pairs[i]; local v=tonumber(pairs[i+1])
              if k=='sent' or k=='ok' or k=='demand' then o[k]=o[k]+v
              elseif string.sub(k,1,1)=='b' then local bin=string.sub(k,2); o.bins[bin]=(o.bins[bin] or 0)+v end
            end
          end
          local elapsed=now-epoch*windowMs
          if elapsed>=windowMs/4 then
            o.currentRps=tonumber(redis.call('HGET',ARGV[3]..':signal:'..epoch,'sent') or 0)*1000/elapsed
          else
            o.currentRps=tonumber(redis.call('HGET',ARGV[3]..':signal:'..(epoch-1),'sent') or 0)*1000/windowMs
          end
          o.waiting=redis.call('ZCARD',KEYS[3]); o.pending=redis.call('ZCARD',KEYS[2])
          local lastCut=model.guard and model.guard.lastCutAt or 0
          o.agedPending=redis.call('ZCOUNT',KEYS[2],'('..(lastCut+tonumber(ARGV[2])),now+tonumber(ARGV[2])-tonumber(ARGV[4]))
          local generation=model.errorProbe and model.errorProbe.generation or 0
          local values=redis.call('HMGET',ARGV[3]..':generation:'..generation,'sent','ok','failed','skipped','started')
          o.generationSent=tonumber(values[1]) or 0; o.generationOk=tonumber(values[2]) or 0
          o.generationFailed=tonumber(values[3]) or 0; o.generationSkipped=tonumber(values[4]) or 0
          o.generationStartedAt=tonumber(values[5]) or 0
          return {raw,cjson.encode(o)}`,
            3,
            `${base}:model`,
            `${base}:pending`,
            `${base}:admission`,
            this.windowMs,
            this.replyTimeoutMs,
            base,
            this.slowReplyGraceMs
        )) as string[];
        if (result.length !== 2) return;
        const model = JSON.parse(result[0]) as AdaptiveModel;
        const observation = JSON.parse(result[1]) as ReplyPressureObservation;
        const next = guardReplyPressure(model, observation, {
            ...this.errorOptions,
            capacityTtlMs: this.capacityTtlMs
        });
        const won = await this.redis.eval(
            `if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
             redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[3]); return 1`,
            1,
            `${base}:model`,
            result[0],
            JSON.stringify(next),
            this.retentionMs
        );
        if (won) this.summaries.set(base.slice(-16), next);
    }
    snapshot() {
        return [...this.summaries].slice(-16).map(([connection, m]) => ({
            connection,
            strategy: this.strategy,
            guardEnabled: this.guardEnabled,
            replyPressure: m.guard,
            recovery: m.recovery,
            cooldownUntil: m.errorProbe?.cooldownUntil,
            retreats: m.errorProbe?.retreats || 0,
            rate: m.rate,
            operatingRate: m.operatingRate,
            surfacePrediction: m.surfacePrediction,
            baselineMs: m.baselineMs,
            replyMs: m.previousReplyMs,
            updates: m.updates,
            successes: m.successes,
            failures: m.failures,
            skipped: m.skipped,
            cells: Object.keys(m.cells).length,
            reason: m.reason,
            lastHealthyRate: this.strategy === 'errors' ? m.errorProbe?.healthyRate : m.probe?.healthyRate,
            lastHealthyReplyMs: this.strategy === 'errors' ? m.errorProbe?.healthyReplyMs : m.probe?.healthyReplyMs
        }));
    }
}
