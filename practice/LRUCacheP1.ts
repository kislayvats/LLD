export class Node<K, V> {
  key!: K;
  value!: V;
  next: Node<K, V> | null = null;
  prev: Node<K, V> | null = null;
  constructor(key: K, value: V) {
    this.key = key;
    this.value = value;
  }
}

// DLL
class DoublyLinkedList<K, V> {
  private head: Node<K, V>;
  private tail: Node<K, V>;
  constructor() {
    this.head = new Node(null as unknown as K, null as unknown as V);
    this.tail = new Node(null as unknown as K, null as unknown as V);
  }

  // add node to start: after head
  addNodeToStart(node: Node<K, V>): void {
    node.next = this.head.next;
    this.head.next!.prev = node;
    node.prev = this.head;
    this.head.next = node;
  }

  // move node to start : after head
  moveNodeToStart(node: Node<K, V>): void {
    this.removeNode(node);
    this.addNodeToStart(node);
  }

  // remove node
  removeNode(node: Node<K, V>): void {
    node.prev!.next = node.next;
    node.next!.prev = node.prev;
  }

  // remove last node : just befor tail
  removeLast() {
    if (this.tail.prev == this.head) {
      return null;
    }
    const last = this.tail.prev!;
    this.removeNode(last);
    return last;
  }
}

// LRU CACHE
class LRUCache<K, V> {
  private capacity: number;
  private map: Map<K, Node<K, V>>;
  private list: DoublyLinkedList<K, V>;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.map = new Map();
    this.list = new DoublyLinkedList();
  }

  get(key: K): V | null {
    if (!this.map.get(key)) return null;
    const foundNode = this.map.get(key)!;
    this.list.moveNodeToStart(foundNode);
    return foundNode!.value;
  }
  put(key: K, value: V) {
    if (this.map.get(key)) {
      const node = this.map.get(key)!;
      node.value = value;
      this.list.moveNodeToStart(node);
    } else {
      if (this.map.size == this.capacity) {
        const lru = this.list.removeLast();
        if (lru) {
          this.map.delete(lru.key);
        }
      }

      const newNode = new Node(key, value);
      this.list.addNodeToStart(newNode);
      this.map.set(key, newNode);
    }
  }
}
