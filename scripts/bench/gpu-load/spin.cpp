// D3D11 spinning load. Prints "adapter ..." once and "fps N" once a second. Vsync is off.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <d3d11.h>
#include <d3dcompiler.h>
#include <dxgi.h>
#include <cstdio>
#include <cstdint>
#include <chrono>
#include <string>

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "d3dcompiler.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "user32.lib")

static const char *kVS = R"(
struct VSOut { float4 pos : SV_POSITION; float2 uv : TEXCOORD0; };
VSOut main(uint id : SV_VertexID) {
  float2 p[3] = { float2(-1.0, -1.0), float2(-1.0, 3.0), float2(3.0, -1.0) };
  VSOut o; o.pos = float4(p[id], 0.0, 1.0); o.uv = p[id] * 0.5 + 0.5; return o;
})";

static const char *kPS = R"(
cbuffer C : register(b0) { float t; float extra; float2 pad; };
float4 main(float4 pos : SV_POSITION, float2 uv : TEXCOORD0) : SV_TARGET {
  float2 p = uv * 8.0 - 4.0;
  float z = 0.0;
  [loop] for (int i = 0; i < 8; i++) {
    p = float2(p.x * p.x - p.y * p.y, 2.0 * p.x * p.y) + float2(0.3 * sin(t), 0.3 * cos(t * 0.7));
    z += 1.0 / (1.0 + dot(p, p));
  }
  return float4(frac(z + t), frac(z * 0.7 + extra), 0.35 + 0.25 * frac(z), 1.0);
})";

static bool g_run = true;
static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM w, LPARAM l) {
  if (msg == WM_CLOSE || msg == WM_DESTROY) { g_run = false; PostQuitMessage(0); return 0; }
  return DefWindowProcA(hwnd, msg, w, l);
}

static ID3DBlob *compile(const char *src, const char *entry, const char *model) {
  ID3DBlob *blob = nullptr, *err = nullptr;
  HRESULT hr = D3DCompile(src, strlen(src), nullptr, nullptr, nullptr, entry, model, D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &blob, &err);
  if (FAILED(hr)) {
    fprintf(stderr, "shader: %s\n", err ? (const char *)err->GetBufferPointer() : "compile failed");
    if (err) err->Release();
    return nullptr;
  }
  if (err) err->Release();
  return blob;
}

int main() {
  setvbuf(stdout, nullptr, _IONBF, 0);
  WNDCLASSA wc = {};
  wc.lpfnWndProc = WndProc;
  wc.hInstance = GetModuleHandleA(nullptr);
  wc.lpszClassName = "WlBenchGpu";
  RegisterClassA(&wc);
  HWND hwnd = CreateWindowExA(0, wc.lpszClassName, "WhosLive bench GPU", WS_OVERLAPPEDWINDOW | WS_VISIBLE,
    CW_USEDEFAULT, CW_USEDEFAULT, 1280, 720, nullptr, nullptr, wc.hInstance, nullptr);
  if (!hwnd) { fprintf(stderr, "no window\n"); return 1; }

  DXGI_SWAP_CHAIN_DESC sd = {};
  sd.BufferCount = 2;
  sd.BufferDesc.Width = 1280;
  sd.BufferDesc.Height = 720;
  sd.BufferDesc.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
  sd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
  sd.OutputWindow = hwnd;
  sd.SampleDesc.Count = 1;
  sd.Windowed = TRUE;
  sd.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;

  ID3D11Device *device = nullptr;
  ID3D11DeviceContext *ctx = nullptr;
  IDXGISwapChain *swap = nullptr;
  D3D_FEATURE_LEVEL fl;
  HRESULT hr = D3D11CreateDeviceAndSwapChain(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0, nullptr, 0, D3D11_SDK_VERSION, &sd, &swap, &device, &fl, &ctx);
  const char *kind = "hardware";
  if (FAILED(hr)) {
    sd.SwapEffect = DXGI_SWAP_EFFECT_DISCARD;
    sd.BufferCount = 1;
    hr = D3D11CreateDeviceAndSwapChain(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, 0, nullptr, 0, D3D11_SDK_VERSION, &sd, &swap, &device, &fl, &ctx);
    kind = "warp";
  }
  if (FAILED(hr)) { fprintf(stderr, "d3d11 failed\n"); return 1; }

  IDXGIDevice *dxgi = nullptr;
  if (SUCCEEDED(device->QueryInterface(IID_PPV_ARGS(&dxgi)))) {
    IDXGIAdapter *adapter = nullptr;
    if (SUCCEEDED(dxgi->GetAdapter(&adapter))) {
      DXGI_ADAPTER_DESC desc = {};
      adapter->GetDesc(&desc);
      char name[128];
      WideCharToMultiByte(CP_UTF8, 0, desc.Description, -1, name, sizeof(name), nullptr, nullptr);
      printf("adapter %s (%s)\n", name, kind);
      adapter->Release();
    }
    dxgi->Release();
  } else {
    printf("adapter unknown (%s)\n", kind);
  }

  ID3D11Texture2D *back = nullptr;
  swap->GetBuffer(0, IID_PPV_ARGS(&back));
  ID3D11RenderTargetView *rtv = nullptr;
  device->CreateRenderTargetView(back, nullptr, &rtv);
  back->Release();

  ID3DBlob *vsb = compile(kVS, "main", "vs_5_0");
  ID3DBlob *psb = compile(kPS, "main", "ps_5_0");
  if (!vsb || !psb) return 1;
  ID3D11VertexShader *vs = nullptr;
  ID3D11PixelShader *ps = nullptr;
  device->CreateVertexShader(vsb->GetBufferPointer(), vsb->GetBufferSize(), nullptr, &vs);
  device->CreatePixelShader(psb->GetBufferPointer(), psb->GetBufferSize(), nullptr, &ps);
  vsb->Release();
  psb->Release();

  struct CB { float t, extra, pad0, pad1; } cbData = {};
  D3D11_BUFFER_DESC bd = {};
  bd.ByteWidth = sizeof(CB);
  bd.Usage = D3D11_USAGE_DYNAMIC;
  bd.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
  bd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
  ID3D11Buffer *cb = nullptr;
  device->CreateBuffer(&bd, nullptr, &cb);

  D3D11_VIEWPORT vp = { 0, 0, 1280, 720, 0, 1 };
  auto start = std::chrono::steady_clock::now();
  auto last = start;
  int frames = 0;
  while (g_run) {
    MSG msg;
    while (PeekMessageA(&msg, nullptr, 0, 0, PM_REMOVE)) {
      TranslateMessage(&msg);
      DispatchMessageA(&msg);
    }
    if (!g_run) break;
    auto now = std::chrono::steady_clock::now();
    float sec = std::chrono::duration<float>(now - start).count();
    D3D11_MAPPED_SUBRESOURCE mapped;
    if (SUCCEEDED(ctx->Map(cb, 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped))) {
      cbData.t = sec;
      cbData.extra = 0.15f;
      memcpy(mapped.pData, &cbData, sizeof(cbData));
      ctx->Unmap(cb, 0);
    }
    ctx->OMSetRenderTargets(1, &rtv, nullptr);
    ctx->RSSetViewports(1, &vp);
    ctx->VSSetShader(vs, nullptr, 0);
    ctx->PSSetShader(ps, nullptr, 0);
    ctx->PSSetConstantBuffers(0, 1, &cb);
    ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    for (int i = 0; i < 4; i++) ctx->Draw(3, 0);
    swap->Present(0, 0);
    frames++;
    float dt = std::chrono::duration<float>(now - last).count();
    if (dt >= 1.f) {
      printf("fps %.1f\n", frames / dt);
      frames = 0;
      last = now;
    }
  }
  return 0;
}
