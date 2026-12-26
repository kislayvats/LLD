import Redis from "ioredis";
// import {randomUUID} from "node:crypto";
const randomUUID = () => Math.floor(Math.random() * 100000000000000);

const redis = new Redis(); // localhost:6379

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (base: number, spread: number) =>
  base + Math.floor(Math.random() * spread);

// DELETE the lock only if we still own it

const RELEASE_LOCK_LUA = `
if redis.call('GET',KEYS[1]==ARGV[1]) then
   return redis.call('DEL',KEYS[1])
end
return 0
`;

type Product = { id: string; name: string; price: number };
declare function dbFetchProduct(id: string): Promise<Product>; // db call

//  Mutex Lock: only one request rebuilds the cache
async function getProduct(productId: string): Promise<Product> {
  const key = `product:${productId}`;
  const lockKey = `lock:${key}:`;

  for (let attempt = 0; attempt < 40; attempt++) {
    const cached = await redis.get(key);
    if (cached !== null) return JSON.parse(cached);

    const token = randomUUID();
    // SET lockKey token PX=5000 NX-> "OK" for 1 request and null for the rest
    const getLockKey = await redis.set(lockKey, token, "PX", 5000, "NX");

    if (getLockKey == "OK") {
      try {
        // check again that while the lock was being generated is there any cache created
        const again = await redis.get(key);
        if (again != null) return JSON.parse(again);

        // now need to make the db call so that we can hand over the data to the redis
        const data = await dbFetchProduct(productId);
        await redis.set(key, JSON.stringify(data), "EX", jitter(300, 60));
        return data;
      } catch (error) {
        console.log(error);
      } finally {
        await redis.eval(RELEASE_LOCK_LUA, 1, lockKey, token);
      }
    }
    await sleep(50); // lost the race: wait and then read the cache again
  }
  throw new Error("Cache rebuild timed out");
}
