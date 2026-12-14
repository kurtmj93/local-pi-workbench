"""Headless multi-view Blender renderer + GLB exporter for Local Pi Workbench.

Run via:
  blender --background <file.blend> --python render_previews.py -- \
    --out-dir <dir> --engine BLENDER_WORKBENCH --res 768 --export-glb

Emits `BPY_PREVIEWS_JSON:[...]` with rendered PNG paths and optional preview.glb.
"""

import argparse
import json
import math
import os
import sys

import bpy
from mathutils import Vector


def parse_args():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []
    parser = argparse.ArgumentParser()
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--engine", default="BLENDER_WORKBENCH")
    parser.add_argument("--res", type=int, default=768)
    parser.add_argument("--export-glb", action="store_true")
    return parser.parse_args(argv)


def scene_bounds(scene):
    depsgraph = bpy.context.evaluated_depsgraph_get()
    meshes = [o for o in scene.objects if o.type == "MESH" and not o.hide_viewport]
    non_catcher = [o for o in meshes if not getattr(o, "is_shadow_catcher", False)]
    targets = non_catcher or meshes
    gmin = [math.inf, math.inf, math.inf]
    gmax = [-math.inf, -math.inf, -math.inf]
    count = 0
    for obj in targets:
        eval_obj = obj.evaluated_get(depsgraph)
        for corner in eval_obj.bound_box:
            pt = eval_obj.matrix_world @ Vector(corner)
            gmin[0] = min(gmin[0], pt.x)
            gmin[1] = min(gmin[1], pt.y)
            gmin[2] = min(gmin[2], pt.z)
            gmax[0] = max(gmax[0], pt.x)
            gmax[1] = max(gmax[1], pt.y)
            gmax[2] = max(gmax[2], pt.z)
            count += 1
    if count == 0:
        return Vector((0, 0, 0)), 2.0
    center = Vector(((gmin[0] + gmax[0]) * 0.5, (gmin[1] + gmax[1]) * 0.5, (gmin[2] + gmax[2]) * 0.5))
    radius = max(0.1, (Vector(gmax) - Vector(gmin)).length * 0.5)
    return center, radius


def aim_camera(cam_obj, loc, target):
    cam_obj.location = loc
    direction = target - loc
    rot_quat = direction.to_track_quat("-Z", "Y")
    cam_obj.rotation_euler = rot_quat.to_euler()


def pick_engine(requested):
    # Built-in engines are always accepted by enum property on scene.render.engine
    prop = bpy.types.RenderSettings.bl_rna.properties["engine"]
    valid = {item.identifier for item in prop.enum_items}
    if requested in valid:
        return requested
    for fallback in ("BLENDER_WORKBENCH", "BLENDER_EEVEE_NEXT", "BLENDER_EEVEE", "CYCLES"):
        if fallback in valid:
            return fallback
    return next(iter(valid))


def main():
    args = parse_args()
    os.makedirs(args.out_dir, exist_ok=True)
    scene = bpy.context.scene
    center, radius = scene_bounds(scene)

    # Hide shadow-catcher planes (e.g. 300m studio floors) during preview render/GLB export
    non_catcher = [
        o for o in scene.objects
        if o.type == "MESH" and not o.hide_viewport and not getattr(o, "is_shadow_catcher", False)
    ]
    if non_catcher:
        for o in scene.objects:
            if o.type == "MESH" and getattr(o, "is_shadow_catcher", False):
                o.hide_render = True
                o.hide_viewport = True

    outputs = []

    # Optional GLB export for the interactive Three.js viewport
    if args.export_glb:
        glb_path = os.path.join(args.out_dir, "preview.glb")
        try:
            bpy.ops.export_scene.gltf(
                filepath=glb_path,
                export_format="GLB",
                export_apply=True,
                export_yup=True,
            )
            if os.path.isfile(glb_path) and os.path.getsize(glb_path) > 0:
                outputs.append({
                    "id": "preview-glb",
                    "label": "Interactive 3D (.glb)",
                    "path": glb_path,
                    "kind": "glb",
                    "mimeType": "model/gltf-binary",
                })
        except Exception as exc:
            print(f"GLB export warning: {exc}", file=sys.stderr)

    # Configure fast deterministic studio render settings
    scene.render.engine = pick_engine(args.engine)
    scene.render.resolution_x = max(256, min(1536, args.res))
    scene.render.resolution_y = max(256, min(1536, args.res))
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    if scene.render.engine == "BLENDER_WORKBENCH":
        scene.display.shading.light = "STUDIO"
        scene.display.shading.color_type = "MATERIAL"
        scene.display.shading.show_shadows = True
        scene.display.shading.show_cavity = True

    orig_camera = scene.camera
    if orig_camera is not None:
        out_path = os.path.join(args.out_dir, "active_camera.png")
        scene.render.filepath = out_path
        bpy.ops.render.render(write_still=True)
        if os.path.isfile(out_path):
            outputs.append({
                "id": "active_camera",
                "label": f"Active Camera ({orig_camera.name})",
                "path": out_path,
                "kind": "image",
                "mimeType": "image/png",
            })

    # Create temporary multi-view camera
    cam_data = bpy.data.cameras.new("_WorkbenchPreviewCam")
    cam_data.lens = 50.0
    cam_data.clip_start = max(0.001, radius * 0.005)
    cam_data.clip_end = max(1000.0, radius * 50.0)
    cam_obj = bpy.data.objects.new("_WorkbenchPreviewCam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    dist = radius * 3.1
    views = [
        ("iso_34", "3/4 Isometric", Vector((1.0, -1.0, 0.72)).normalized() * dist),
        ("front", "Front", Vector((0.0, -1.0, 0.08)).normalized() * dist),
        ("side", "Right Side", Vector((1.0, 0.0, 0.08)).normalized() * dist),
        ("top", "Top", Vector((0.0, -0.05, 1.0)).normalized() * dist),
    ]

    for vid, label, offset in views:
        aim_camera(cam_obj, center + offset, center)
        out_path = os.path.join(args.out_dir, f"{vid}.png")
        scene.render.filepath = out_path
        bpy.ops.render.render(write_still=True)
        if os.path.isfile(out_path):
            outputs.append({
                "id": vid,
                "label": label,
                "path": out_path,
                "kind": "image",
                "mimeType": "image/png",
            })

    print("BPY_PREVIEWS_JSON:" + json.dumps(outputs))


if __name__ == "__main__":
    main()
