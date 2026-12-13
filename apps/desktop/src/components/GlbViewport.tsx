import { Box, Grid3X3, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

export function GlbViewport({ url }: { url: string }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const [wireframe, setWireframe] = useState(false);
  const [showGrid, setShowGrid] = useState(true);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [stats, setStats] = useState<{ meshes: number; triangles: number } | null>(null);

  const sceneRefs = useRef<{
    root: THREE.Object3D | null;
    grid: THREE.GridHelper | null;
    resetView: (() => void) | null;
  }>({ root: null, grid: null, resetView: null });

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    setStatus("loading");
    setErrorMsg(null);

    const width = container.clientWidth || 360;
    const height = container.clientHeight || 260;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0a110e);

    const camera = new THREE.PerspectiveCamera(45, width / height, 0.01, 1000);
    camera.position.set(2.5, 2.0, 2.5);

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    container.innerHTML = "";
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;

    // Studio three-point lighting
    scene.add(new THREE.AmbientLight(0xffffff, 0.65));
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.3);
    keyLight.position.set(5, 8, 6);
    scene.add(keyLight);
    const fillLight = new THREE.DirectionalLight(0x6ee7b7, 0.55);
    fillLight.position.set(-5, 3, -4);
    scene.add(fillLight);

    const grid = new THREE.GridHelper(10, 20, 0x273b33, 0x17241f);
    grid.visible = showGrid;
    scene.add(grid);
    sceneRefs.current.grid = grid;

    let disposed = false;
    const loader = new GLTFLoader();
    loader.load(
      url,
      (gltf) => {
        if (disposed) return;
        const root = gltf.scene;
        scene.add(root);
        sceneRefs.current.root = root;

        let meshes = 0;
        let triangles = 0;
        root.traverse((obj) => {
          if ((obj as THREE.Mesh).isMesh) {
            meshes += 1;
            const mesh = obj as THREE.Mesh;
            const geom = mesh.geometry;
            if (geom.index) triangles += Math.floor(geom.index.count / 3);
            else if (geom.attributes.position) {
              triangles += Math.floor(geom.attributes.position.count / 3);
            }
          }
        });
        setStats({ meshes, triangles });

        const box = new THREE.Box3().setFromObject(root);
        const center = box.getCenter(new THREE.Vector3());
        const size = box.getSize(new THREE.Vector3());
        const radius = Math.max(0.1, size.length() * 0.5);

        const fitCamera = () => {
          controls.target.copy(center);
          camera.position.set(
            center.x + radius * 1.9,
            center.y + radius * 1.35,
            center.z + radius * 1.9,
          );
          camera.near = Math.max(0.005, radius * 0.01);
          camera.far = Math.max(100, radius * 50);
          camera.updateProjectionMatrix();
          controls.update();
        };
        fitCamera();
        sceneRefs.current.resetView = fitCamera;
        setStatus("ready");
      },
      undefined,
      (err) => {
        if (disposed) return;
        setStatus("error");
        setErrorMsg(err instanceof Error ? err.message : "Failed to load .glb");
      },
    );

    const ro = new ResizeObserver(() => {
      if (!container || disposed) return;
      const w = container.clientWidth || 360;
      const h = container.clientHeight || 260;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });
    ro.observe(container);

    let rafId = 0;
    const animate = () => {
      if (disposed) return;
      rafId = requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      ro.disconnect();
      controls.dispose();
      renderer.dispose();
      sceneRefs.current = { root: null, grid: null, resetView: null };
    };
  }, [url]);

  useEffect(() => {
    const root = sceneRefs.current.root;
    if (!root) return;
    root.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mat = (obj as THREE.Mesh).material;
        const mats = Array.isArray(mat) ? mat : [mat];
        for (const m of mats) {
          if ("wireframe" in m) {
            (m as THREE.MeshStandardMaterial).wireframe = wireframe;
          }
        }
      }
    });
  }, [wireframe]);

  useEffect(() => {
    if (sceneRefs.current.grid) {
      sceneRefs.current.grid.visible = showGrid;
    }
  }, [showGrid]);

  return (
    <div className="overflow-hidden rounded-xl border border-zinc-700 bg-zinc-950">
      <div className="flex items-center justify-between border-b border-zinc-800 px-2.5 py-1.5 text-[11px]">
        <div className="flex items-center gap-1.5 font-medium text-zinc-200">
          <Box className="h-3.5 w-3.5 text-emerald-400" />
          <span>Interactive 3D Viewport (.glb)</span>
          {stats && (
            <span className="font-mono text-[10px] text-zinc-400">
              {stats.meshes} mesh · {stats.triangles.toLocaleString()} tris
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setWireframe((v) => !v)}
            className={`rounded px-1.5 py-0.5 text-[10px] ${
              wireframe ? "bg-emerald-500/25 text-emerald-200" : "bg-zinc-800 text-zinc-400 hover:text-zinc-200"
            }`}
          >
            Wireframe
          </button>
          <button
            type="button"
            onClick={() => setShowGrid((v) => !v)}
            className={`rounded p-1 ${
              showGrid ? "bg-emerald-500/25 text-emerald-200" : "bg-zinc-800 text-zinc-400"
            }`}
            title="Toggle Grid"
          >
            <Grid3X3 className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => sceneRefs.current.resetView?.()}
            className="rounded bg-zinc-800 p-1 text-zinc-400 hover:text-zinc-200"
            title="Reset Camera"
          >
            <RotateCcw className="h-3 w-3" />
          </button>
        </div>
      </div>

      <div className="relative h-64 w-full">
        <div ref={mountRef} className="h-full w-full cursor-grab active:cursor-grabbing" />
        {status === "loading" && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-zinc-950/60 text-xs text-zinc-300">
            Loading 3D model…
          </div>
        )}
        {status === "error" && (
          <div className="absolute inset-0 flex items-center justify-center bg-zinc-950/80 p-4 text-center text-xs text-rose-300">
            {errorMsg}
          </div>
        )}
      </div>
    </div>
  );
}
