// the node (single element) of the DLL
export class NodeL<K, V> {
  key!: K;
  value!: V;
  next: NodeL<K, V> | null = null;
  prev: NodeL<K, V> | null = null;
  constructor(key: K, value: V) {
    this.key = key;
    this.value = value;
  }
}

// DLL
export class DoublyLinkedList<K, V> {
  private head: NodeL<K, V>;
  private tail: NodeL<K, V>;

  constructor() {
    this.head = new NodeL(null as unknown as K, null as unknown as V);
    this.tail = new NodeL(null as unknown as K, null as unknown as V);
    this.head.next = this.tail;
    this.tail.prev = this.head;
  }
  // add the node right after head
  addNodeToFront(node: NodeL<K, V>): void {
    node.next = this.head.next;
    node.prev = this.head;
    this.head.next = node;
    node.next!.prev = node;
  }

  // remove the node
  remove(node: NodeL<K, V>): void {
    node!.prev!.next = node!.next;
    node!.next!.prev = node!.prev;
  }

  // move the node to the front
  move(node: NodeL<K, V>): void {
    this.remove(node);
    this.addNodeToFront(node);
  }

  //  remove the last node
  removeLast() {
    if (this.tail.prev == this.head) {
      return null;
    }
    const last = this.tail.prev!;
    this.remove(last);
    return last;
  }
}

// LRU Cache

export class LRUCache<K, V> {
  private readonly capacity: number;
  private readonly map: Map<K, NodeL<K, V>>;
  private readonly list: DoublyLinkedList<K, V>;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.map = new Map();
    this.list = new DoublyLinkedList();
  }

  get(key: K) {
    if (!this.map.has(key)) {
      return null;
    }
    const node = this.map.get(key)!;
    this.list.move(node);

    return node!.value;
  }
  put(key: K, value: V) {
    if (this.map.has(key)) {
      const node = this.map.get(key)!;
      node.value = value;
      this.list.move(node);
    } else {
      if (this.capacity == this.map.size) {
        const lru = this.list.removeLast();
        if (lru != null) {
          this.map.delete(lru.key);
        }
      }
      const newNode = new NodeL(key, value);
      this.list.addNodeToFront(newNode);
      this.map.set(key, newNode);
    }
  }
}
