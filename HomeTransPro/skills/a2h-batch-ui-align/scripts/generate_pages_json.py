#!/usr/bin/env python3
"""
Generate pages.json with topological ordering from UTG graph and captured pages.

Usage:
    python generate_pages_json.py <utg.json> <ui_info_root> <output_pages.json>

Reads:
- utg.json: UTG graph with nodes and edges
- ui_info_root/page_NNNN_*/meta.json: each page's metadata (click_path breadcrumb)

Writes:
- output_pages.json: pages array with topological ordering

Algorithm:
1. Build adjacency list from UTG edges (source → target)
2. Topological sort (Kahn's algorithm) with cycle breaking
3. For cycles: keep edge with higher out-degree node as source
4. Extract ui_sequence from each page's meta.json click_path
"""

import json
import sys
from pathlib import Path
from collections import defaultdict, deque


def load_utg(utg_path):
    """Load UTG graph and return nodes, edges."""
    with open(utg_path, 'r', encoding='utf-8') as f:
        utg = json.load(f)
    return utg.get('nodes', []), utg.get('edges', [])


def build_graph(nodes, edges):
    """Build adjacency list and compute in/out degrees."""
    # Map node_id to node
    node_map = {n['id']: n for n in nodes}

    # Adjacency list
    adj = defaultdict(list)
    in_degree = defaultdict(int)
    out_degree = defaultdict(int)

    for edge in edges:
        src = edge['source']
        tgt = edge['target']
        if src in node_map and tgt in node_map:
            adj[src].append(tgt)
            in_degree[tgt] += 1
            out_degree[src] += 1
            if src not in in_degree:
                in_degree[src] = 0
            if tgt not in out_degree:
                out_degree[tgt] = 0

    return node_map, adj, in_degree, out_degree


def topological_sort(node_map, adj, in_degree, out_degree):
    """
    Topological sort with cycle breaking.
    For cycles: remove edge where source has lower out-degree.
    """
    # Copy in_degree for modification
    degree = dict(in_degree)
    sorted_nodes = []
    queue = deque([n for n in node_map if degree.get(n, 0) == 0])

    visited = set()
    while queue:
        node = queue.popleft()
        if node in visited:
            continue
        visited.add(node)
        sorted_nodes.append(node)

        for neighbor in adj[node]:
            degree[neighbor] -= 1
            if degree[neighbor] == 0:
                queue.append(neighbor)

    # Handle cycles: remaining nodes with in_degree > 0
    remaining = [n for n in node_map if n not in visited]
    if remaining:
        # Break cycles by keeping edges from higher out-degree nodes
        # Simple heuristic: sort by out_degree descending
        remaining.sort(key=lambda n: out_degree.get(n, 0), reverse=True)
        sorted_nodes.extend(remaining)

    return sorted_nodes


def find_page_dir(ui_info_root, node_id):
    """Find page_NNNN_* directory matching node_id (activity/fragment name)."""
    ui_info_path = Path(ui_info_root)
    for page_dir in ui_info_path.glob('page_*'):
        if page_dir.is_dir():
            # Extract activity name from page_NNNN_ActivityName
            parts = page_dir.name.split('_', 2)
            if len(parts) >= 3 and parts[2] == node_id.split(':')[-1].split('@')[-1]:
                return page_dir
    return None


def extract_ui_sequence(page_dir):
    """Extract ui_sequence from meta.json click_path breadcrumb."""
    meta_path = page_dir / 'meta.json'
    if not meta_path.exists():
        return ""

    with open(meta_path, 'r', encoding='utf-8') as f:
        meta = json.load(f)

    click_path = meta.get('click_path', [])
    if not click_path:
        return ""

    # Join breadcrumb with →
    return " → ".join(click_path)


def main():
    if len(sys.argv) != 4:
        print(f"Usage: {sys.argv[0]} <utg.json> <ui_info_root> <output_pages.json>")
        sys.exit(1)

    utg_path = sys.argv[1]
    ui_info_root = sys.argv[2]
    output_path = sys.argv[3]

    # Load UTG
    nodes, edges = load_utg(utg_path)
    print(f"Loaded UTG: {len(nodes)} nodes, {len(edges)} edges")

    # Build graph
    node_map, adj, in_degree, out_degree = build_graph(nodes, edges)

    # Topological sort
    sorted_node_ids = topological_sort(node_map, adj, in_degree, out_degree)
    print(f"Topological sort: {len(sorted_node_ids)} nodes ordered")

    # Generate pages array
    pages = []
    for node_id in sorted_node_ids:
        node = node_map[node_id]
        # Only include activity/fragment nodes (not dialogs/menus)
        if not node_id.startswith('activity:') and not node_id.startswith('fragment:'):
            continue

        page_dir = find_page_dir(ui_info_root, node_id)
        if not page_dir:
            print(f"Warning: No page directory found for {node_id}")
            continue

        ui_sequence = extract_ui_sequence(page_dir)
        pages.append({
            "page_dir": str(page_dir.absolute()),
            "ui_sequence": ui_sequence if ui_sequence else ""
        })

    # Write output
    output = {"pages": pages}
    with open(output_path, 'w', encoding='utf-8') as f:
        json.dump(output, f, indent=2, ensure_ascii=False)

    print(f"Generated {output_path}: {len(pages)} pages with topological ordering")


if __name__ == '__main__':
    main()
