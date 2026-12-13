"""Deterministic Blender (bpy) geometry & scene auditor.

Run via:
  blender --background <file.blend> --python audit_bpy.py -- --json --ground-tol 0.01 --clash-tol 0.002

Emits a single JSON object prefixed with `BPY_AUDIT_JSON:` to stdout so callers
can parse structured findings cleanly alongside any Blender startup logs.
"""

import argparse
import json
import math
import os
import sys

import bpy
import bmesh
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from bpy_extras.object_utils import world_to_camera_view


def parse_args():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []
    parser = argparse.ArgumentParser()
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--ground-tol", type=float, default=0.01)
    parser.add_argument("--clash-tol", type=float, default=0.002)
    parser.add_argument("--max-bvh-objects", type=int, default=64)
    return parser.parse_args(argv)


def world_bbox(obj):
    mat = obj.matrix_world
    pts = [mat @ Vector(corner) for corner in obj.bound_box]
    xs = [p.x for p in pts]
    ys = [p.y for p in pts]
    zs = [p.z for p in pts]
    return (min(xs), min(ys), min(zs)), (max(xs), max(ys), max(zs))


def aabb_overlap(b1, b2, tol):
    (min1, max1), (min2, max2) = b1, b2
    return (
        max1[0] - tol > min2[0]
        and max2[0] - tol > min1[0]
        and max1[1] - tol > min2[1]
        and max2[1] - tol > min1[1]
        and max1[2] - tol > min2[2]
        and max2[2] - tol > min1[2]
    )


def main():
    args = parse_args()
    scene = bpy.context.scene
    depsgraph = bpy.context.evaluated_depsgraph_get()

    findings = []
    metrics = {
        "meshObjects": 0,
        "totalVertices": 0,
        "totalFaces": 0,
        "nonManifoldEdges": 0,
        "bvhClashes": 0,
        "missingMaterials": 0,
        "missingUvs": 0,
    }
    scene_objects = []

    meshes = [o for o in scene.objects if o.type == "MESH" and not o.hide_viewport]
    metrics["meshObjects"] = len(meshes)

    if not meshes:
        findings.append({
            "severity": "error",
            "category": "bpy_geometry",
            "path": bpy.data.filepath or "<scene>",
            "location": "Scene",
            "code": "BPY_EMPTY_SCENE",
            "message": "Scene contains 0 visible mesh objects.",
        })

    global_min = [math.inf, math.inf, math.inf]
    global_max = [-math.inf, -math.inf, -math.inf]
    bvh_entries = []

    for obj in meshes:
        eval_obj = obj.evaluated_get(depsgraph)
        mesh = eval_obj.to_mesh()
        try:
            vcount = len(mesh.vertices)
            fcount = len(mesh.polygons)
            metrics["totalVertices"] += vcount
            metrics["totalFaces"] += fcount

            if vcount == 0 or fcount == 0:
                findings.append({
                    "severity": "error",
                    "category": "bpy_geometry",
                    "path": bpy.data.filepath or "<scene>",
                    "location": f"Object:{obj.name}",
                    "code": "BPY_EMPTY_MESH",
                    "message": f"Mesh '{obj.name}' has {vcount} vertices and {fcount} faces.",
                })
                continue

            # NaN / Inf vertex check
            bad_verts = sum(
                1 for v in mesh.vertices
                if not (math.isfinite(v.co.x) and math.isfinite(v.co.y) and math.isfinite(v.co.z))
            )
            if bad_verts > 0:
                findings.append({
                    "severity": "error",
                    "category": "bpy_geometry",
                    "path": bpy.data.filepath or "<scene>",
                    "location": f"Object:{obj.name}",
                    "code": "BPY_NAN_VERTICES",
                    "message": f"Mesh '{obj.name}' has {bad_verts} non-finite (NaN/Inf) vertex coordinate(s).",
                })

            # Unapplied negative or extreme non-uniform scale check
            sx, sy, sz = obj.scale.x, obj.scale.y, obj.scale.z
            if sx <= 0 or sy <= 0 or sz <= 0:
                findings.append({
                    "severity": "error",
                    "category": "bpy_transform",
                    "path": bpy.data.filepath or "<scene>",
                    "location": f"Object:{obj.name}",
                    "code": "BPY_NEGATIVE_SCALE",
                    "message": f"Object '{obj.name}' has non-positive scale ({sx:.3f}, {sy:.3f}, {sz:.3f}); apply scale and recalculate normals.",
                })
            elif abs(sx - 1.0) > 1e-2 or abs(sy - 1.0) > 1e-2 or abs(sz - 1.0) > 1e-2:
                ratio = max(abs(sx), abs(sy), abs(sz)) / max(1e-6, min(abs(sx), abs(sy), abs(sz)))
                if ratio > 1.5:
                    findings.append({
                        "severity": "warning",
                        "category": "bpy_transform",
                        "path": bpy.data.filepath or "<scene>",
                        "location": f"Object:{obj.name}",
                        "code": "BPY_UNAPPLIED_SCALE",
                        "message": f"Object '{obj.name}' has unapplied non-uniform scale ({sx:.3f}, {sy:.3f}, {sz:.3f}).",
                    })

            # Bounding box
            bmin, bmax = world_bbox(eval_obj)
            for i in range(3):
                global_min[i] = min(global_min[i], bmin[i])
                global_max[i] = max(global_max[i], bmax[i])

            scene_objects.append({
                "name": obj.name,
                "vertices": vcount,
                "faces": fcount,
                "bbox_min": [round(x, 4) for x in bmin],
                "bbox_max": [round(x, 4) for x in bmax],
                "materials": [m.name for m in obj.data.materials if m is not None],
            })

            # BMesh integrity: non-manifold edges, loose geometry, zero-area faces
            bm = bmesh.new()
            try:
                bm.from_mesh(mesh)
                bm.transform(obj.matrix_world)
                non_manifold = sum(1 for e in bm.edges if not e.is_manifold)
                loose_verts = sum(1 for v in bm.verts if len(v.link_edges) == 0)
                zero_faces = sum(1 for f in bm.faces if f.calc_area() < 1e-10)
                metrics["nonManifoldEdges"] += non_manifold

                if non_manifold > 0:
                    # Boundary edges on open thin shells are common warnings; high counts on solid parts flag review.
                    sev = "error" if non_manifold > max(8, int(fcount * 0.25)) else "warning"
                    findings.append({
                        "severity": sev,
                        "category": "bpy_topology",
                        "path": bpy.data.filepath or "<scene>",
                        "location": f"Object:{obj.name}",
                        "code": "BPY_NON_MANIFOLD",
                        "message": f"Mesh '{obj.name}' has {non_manifold} non-manifold edge(s).",
                        "metric": non_manifold,
                    })
                if loose_verts > 0:
                    findings.append({
                        "severity": "warning",
                        "category": "bpy_topology",
                        "path": bpy.data.filepath or "<scene>",
                        "location": f"Object:{obj.name}",
                        "code": "BPY_LOOSE_VERTS",
                        "message": f"Mesh '{obj.name}' has {loose_verts} loose vertex/vertices.",
                    })
                if zero_faces > 0:
                    findings.append({
                        "severity": "warning",
                        "category": "bpy_topology",
                        "path": bpy.data.filepath or "<scene>",
                        "location": f"Object:{obj.name}",
                        "code": "BPY_DEGENERATE_FACES",
                        "message": f"Mesh '{obj.name}' has {zero_faces} zero-area degenerate face(s).",
                    })

                if len(bvh_entries) < args.max_bvh_objects and fcount <= 50000:
                    bmesh.ops.triangulate(bm, faces=bm.faces[:])
                    tree = BVHTree.FromBMesh(bm, epsilon=0.0)
                    bvh_entries.append((obj.name, (bmin, bmax), tree))
            finally:
                bm.free()

            # Materials & UV check
            mats = [m for m in obj.data.materials if m is not None]
            if not mats:
                metrics["missingMaterials"] += 1
                findings.append({
                    "severity": "warning",
                    "category": "bpy_material",
                    "path": bpy.data.filepath or "<scene>",
                    "location": f"Object:{obj.name}",
                    "code": "BPY_NO_MATERIAL",
                    "message": f"Mesh '{obj.name}' has no material assigned.",
                })
            else:
                uses_image_tex = False
                for mat in mats:
                    if mat.use_nodes and mat.node_tree:
                        for node in mat.node_tree.nodes:
                            if node.type == "TEX_IMAGE":
                                uses_image_tex = True
                                img = getattr(node, "image", None)
                                if img and not img.packed_file and img.filepath:
                                    abs_img = bpy.path.abspath(img.filepath)
                                    if not os.path.exists(abs_img):
                                        findings.append({
                                            "severity": "error",
                                            "category": "bpy_material",
                                            "path": bpy.data.filepath or "<scene>",
                                            "location": f"Material:{mat.name}",
                                            "code": "BPY_MISSING_TEXTURE",
                                            "message": f"Texture image '{img.filepath}' referenced by '{mat.name}' does not exist on disk.",
                                        })
                if uses_image_tex and len(obj.data.uv_layers) == 0:
                    metrics["missingUvs"] += 1
                    findings.append({
                        "severity": "error",
                        "category": "bpy_uv",
                        "path": bpy.data.filepath or "<scene>",
                        "location": f"Object:{obj.name}",
                        "code": "BPY_MISSING_UV",
                        "message": f"Mesh '{obj.name}' uses an image texture but has 0 UV layers.",
                    })
        finally:
            eval_obj.to_mesh_clear()

    # Global bounding box & ground plane Z=0 check
    scene_summary = {"objects": scene_objects}
    if meshes and all(math.isfinite(x) for x in global_min + global_max):
        dims = [global_max[i] - global_min[i] for i in range(3)]
        scene_summary["global_bbox_min"] = [round(x, 4) for x in global_min]
        scene_summary["global_bbox_max"] = [round(x, 4) for x in global_max]
        scene_summary["dimensions"] = [round(x, 4) for x in dims]
        if max(dims) < 1e-4:
            findings.append({
                "severity": "error",
                "category": "bpy_scale",
                "path": bpy.data.filepath or "<scene>",
                "location": "Scene",
                "code": "BPY_TINY_SCALE",
                "message": f"Scene bounding box is near-zero ({dims[0]:.5f} x {dims[1]:.5f} x {dims[2]:.5f} m).",
            })
        elif max(dims) > 5000.0:
            findings.append({
                "severity": "warning",
                "category": "bpy_scale",
                "path": bpy.data.filepath or "<scene>",
                "location": "Scene",
                "code": "BPY_HUGE_SCALE",
                "message": f"Scene spans {max(dims):.1f} m (check mm-vs-m unit conversion).",
            })
        if abs(global_min[2]) > args.ground_tol:
            state_word = "floating above" if global_min[2] > 0 else "sunk below"
            findings.append({
                "severity": "warning",
                "category": "bpy_ground",
                "path": bpy.data.filepath or "<scene>",
                "location": "Scene Z=0",
                "code": "BPY_GROUND_OFFSET",
                "message": f"Lowest mesh point is at Z={global_min[2]:.4f} m ({state_word} ground plane Z=0 beyond {args.ground_tol} m tolerance).",
            })

        # Pairwise BVH intersection check across distinct parts
        for i in range(len(bvh_entries)):
            name_a, bbox_a, tree_a = bvh_entries[i]
            for j in range(i + 1, len(bvh_entries)):
                name_b, bbox_b, tree_b = bvh_entries[j]
                if not aabb_overlap(bbox_a, bbox_b, args.clash_tol):
                    continue
                overlaps = tree_a.overlap(tree_b)
                if len(overlaps) > 4:
                    metrics["bvhClashes"] += 1
                    findings.append({
                        "severity": "warning",
                        "category": "bvh_clash",
                        "path": bpy.data.filepath or "<scene>",
                        "location": f"{name_a} <-> {name_b}",
                        "code": "BPY_BVH_CLASH",
                        "message": f"Objects '{name_a}' and '{name_b}' have {len(overlaps)} overlapping triangle pair(s).",
                        "metric": len(overlaps),
                    })

        # Active camera framing check
        cam = scene.camera
        if cam is None:
            findings.append({
                "severity": "warning",
                "category": "bpy_camera",
                "path": bpy.data.filepath or "<scene>",
                "location": "Scene.camera",
                "code": "BPY_NO_CAMERA",
                "message": "Scene has no active camera set.",
            })
        else:
            corners = [
                Vector((x, y, z))
                for x in (global_min[0], global_max[0])
                for y in (global_min[1], global_max[1])
                for z in (global_min[2], global_max[2])
            ]
            ndc = [world_to_camera_view(scene, cam, c) for c in corners]
            behind = any(p.z <= 0 for p in ndc)
            xs = [p.x for p in ndc]
            ys = [p.y for p in ndc]
            out_of_frame = behind or min(xs) < -0.05 or max(xs) > 1.05 or min(ys) < -0.05 or max(ys) > 1.05
            span = max(max(xs) - min(xs), max(ys) - min(ys))
            if out_of_frame:
                findings.append({
                    "severity": "warning",
                    "category": "bpy_camera",
                    "path": bpy.data.filepath or "<scene>",
                    "location": f"Camera:{cam.name}",
                    "code": "BPY_CAMERA_CLIPPED",
                    "message": f"Active camera '{cam.name}' clips or misses part of the scene bounding box.",
                })
            elif span < 0.12:
                findings.append({
                    "severity": "warning",
                    "category": "bpy_camera",
                    "path": bpy.data.filepath or "<scene>",
                    "location": f"Camera:{cam.name}",
                    "code": "BPY_CAMERA_TOO_FAR",
                    "message": f"Scene occupies only {span * 100:.1f}% of camera '{cam.name}' frame.",
                })

    payload = {
        "findings": findings,
        "metrics": metrics,
        "sceneSummary": scene_summary,
    }
    print("BPY_AUDIT_JSON:" + json.dumps(payload))


if __name__ == "__main__":
    main()
