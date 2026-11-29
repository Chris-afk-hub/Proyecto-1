import Ngspice from "https://cdn.jsdelivr.net/gh/tscircuit/ngspice@b12f7bcdec75ff949fed44a9ad8d3d3e8605ad92/src/sim/spice.js";

const ENGINE_VERSION = "ngspice-WASM / tscircuit-ngspice";
const WASM_BASE = "https://cdn.jsdelivr.net/gh/tscircuit/ngspice@b12f7bcdec75ff949fed44a9ad8d3d3e8605ad92/src/sim/";
let modulePromise = null;
let moduleInstance = null;
let commandIndex = 0;
let pendingNetlist = "";
let wakeSimulation = null;
let resolveCurrent = null;
let rejectCurrent = null;
let startupResolve = null;
let startupReject = null;
let startupReady = false;
let lastEngineError = "";
let simulationQueue = Promise.resolve();
const commandList = [" ", "source test.cir", "run", "write out.raw"];

function getInput() {
  if (commandIndex < commandList.length) return commandList[commandIndex++];
  commandIndex = 0;
  return " ";
}

function parseRaw(raw) {
  const text = new TextDecoder("utf-8").decode(raw);
  const marker = text.indexOf("Binary:");
  if (marker < 0) throw new Error("ngspice no generó un archivo RAW binario válido.");
  const header = text.slice(0, marker);
  const lines = header.split(/\r?\n/);
  const varCount = Number((lines.find(x => x.startsWith("No. Variables:")) || "").split(":")[1]);
  const pointCount = Number((lines.find(x => x.startsWith("No. Points:")) || "").split(":")[1]);
  if (!varCount || !pointCount) throw new Error("No se pudieron leer las variables de la simulación.");
  const variableLine = lines.indexOf("Variables:");
  const names = [];
  for (let i = 0; i < varCount; i++) {
    const parts = (lines[variableLine + i + 1] || "").trim().split(/\s+/);
    names.push((parts[1] || "").toLowerCase());
  }
  const offset = marker + 8;
  const view = new DataView(raw.buffer, raw.byteOffset + offset, raw.byteLength - offset);
  const data = Array.from({ length: varCount }, () => new Array(pointCount));
  let k = 0;
  for (let point = 0; point < pointCount; point++) {
    for (let variable = 0; variable < varCount; variable++) {
      if (k + 8 > view.byteLength) throw new Error("El archivo RAW está incompleto.");
      data[variable][point] = view.getFloat64(k, true);
      k += 8;
    }
  }
  const values = {};
  names.forEach((name, i) => values[name] = data[i][pointCount - 1]);
  return { names, data, values, points: pointCount, header };
}

async function initialize(firstNetlist) {
  pendingNetlist = firstNetlist;
  const firstResult = new Promise((resolve, reject) => {
    resolveCurrent = resolve;
    rejectCurrent = reject;
  });
  const ready = new Promise((resolve, reject) => {
    startupResolve = resolve;
    startupReject = reject;
  });
  try {
    moduleInstance = await Ngspice({
      noInitialRun: true,
      locateFile: file => WASM_BASE + file,
      print: () => {},
      printErr: message => {
        const line = String(message || "");
        if (line && !line.includes("can't find the initialization file spinit") && !line.includes("Using SPARSE 1.3")) lastEngineError = line;
      }
    });
    moduleInstance.FS.writeFile("/spinit", "* RiegoLab ngspice init\n");
    moduleInstance.FS.writeFile("/proc/meminfo", "");
    moduleInstance.setGetInput(getInput);
    moduleInstance.setHandleThings(() => {
      moduleInstance.Asyncify.handleAsync(async () => {
        if (commandIndex === 0) {
          try {
            const raw = moduleInstance.FS.readFile("out.raw");
            const result = parseRaw(raw);
            const done = resolveCurrent;
            resolveCurrent = null;
            rejectCurrent = null;
            done?.(result);
          } catch (error) {
            const fail = rejectCurrent;
            resolveCurrent = null;
            rejectCurrent = null;
            fail?.(error);
          }
        }
        if (!startupReady) {
          startupReady = true;
          startupResolve?.();
        }
        if (commandIndex === 0) {
          await new Promise(resolve => { wakeSimulation = resolve; });
        }
        moduleInstance.FS.writeFile("/test.cir", pendingNetlist);
      });
    });
    moduleInstance.runThings();
    await ready;
    return firstResult;
  } catch (error) {
    startupReject?.(error);
    throw error;
  }
}

async function runNetlist(netlist) {
  if (!modulePromise) {
    modulePromise = initialize(netlist);
    return modulePromise;
  }
  await modulePromise;
  return new Promise((resolve, reject) => {
    pendingNetlist = netlist;
    resolveCurrent = resolve;
    rejectCurrent = reject;
    if (!wakeSimulation) {
      reject(new Error("El motor SPICE no está esperando una nueva simulación."));
      return;
    }
    const wake = wakeSimulation;
    wakeSimulation = null;
    wake();
  });
}

function cleanNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function buildNetlist(config, options = {}) {
  const get = id => config.find(part => part.id === id) || {};
  const source = get("source");
  const regulator = get("regulator");
  const controller = get("controller");
  const sensor = get("sensor");
  const relay = get("relay");
  const pump = get("pump");
  const vin = cleanNumber(source.voltage, 12);
  const sourceCapacity = cleanNumber(source.current, 1);
  const vreg = cleanNumber(regulator.voltage, 5);
  const controllerV = cleanNumber(controller.voltage, 5);
  const sensorV = cleanNumber(sensor.voltage, 5);
  const relayV = cleanNumber(relay.voltage, 5);
  const pumpV = cleanNumber(pump.voltage, 12);
  const pumpI = cleanNumber(pump.current, 0.6);
  const controlI = cleanNumber(controller.current, 0.02);
  const sensorI = cleanNumber(sensor.current, 0.01);
  const relayI = cleanNumber(relay.current, 0.04);
  const isBypass = String(regulator.type || "").includes("Bypass");
  const isLinear = String(regulator.type || "").includes("lineal");
  const isMosfet = String(relay.type || "").includes("MOSFET");
  const switchThreshold = isMosfet ? 2.5 : relayV * 0.7;
  const active = !!options.running;
  const soilDry = !!options.soilDry;
  const controllerOutput = String(controller.type || "").includes("ESP32") ? 3.3 : 5;
  const senseVoltage = soilDry ? 0.5 : 4.5;
  const motorResistance = Math.max(0.1, pumpV / pumpI);
  const controllerResistance = Math.max(1, controllerV / controlI);
  const sensorResistance = Math.max(1, sensorV / sensorI);
  const relayResistance = Math.max(1, relayV / relayI);
  const minInput = String(regulator.type || "").includes("LM2596") ? 4.5 : 7;
  const regExpr = isBypass
    ? "V(bus)"
    : String(regulator.type || "").includes("LM2596")
      ? "if(V(bus)>=4.5 && V(bus)<=40,min(" + vreg.toFixed(5) + ",V(bus)-1.3),0)"
      : "if(V(bus)>=" + minInput.toFixed(2) + " && V(bus)<=40," + vreg.toFixed(5) + ",0)";
  const regLoadExpr = isBypass
    ? "0"
    : isLinear
      ? "abs(I(VREGSENSE))"
      : "(V(rail)*abs(I(VREGSENSE)))/(max(V(bus),0.1)*0.85)";
  const coilBranch = isMosfet
    ? "VCOIL ctrl coil_a 0\nRCOIL coil_a 0 1G\n"
    : "VCOIL ctrl coil_a 0\nRCOIL coil_a coil_b " + relayResistance.toFixed(6) + "\nLCOIL coil_b 0 10m\n";
  const ctrlExpr = active
    ? "if(V(rail)>=" + (controllerV * 0.9).toFixed(4) + " && V(rail)<=" + (controllerV * 1.1).toFixed(4) + " && V(rail)>=" + (sensorV * 0.9).toFixed(4) + " && V(rail)<=" + (sensorV * 1.1).toFixed(4) + " && V(sense)<2.5," + controllerOutput.toFixed(3) + ",0)"
    : "0";
  return [
    "RiegoLab - simulacion del unico aspersor",
    "* Motor SPICE: ngspice-WASM. Fuente: resistencia serie generica de 50 miliohm.",
    "* Regulador ideal equivalente; no sustituye un modelo de fabricante del modulo fisico.",
    "* Bomba: carga R-L equivalente calculada desde tension/corriente nominal introducidas.",
    "VMAIN src 0 DC " + vin.toFixed(5),
    "RSOURCE src bus 0.05",
    "BREG rawrail 0 V={" + regExpr + "}",
    "VREGSENSE rawrail rail 0",
    "BREGLOAD bus 0 I={" + regLoadExpr + "}",
    "RCONTROLLER rail 0 " + controllerResistance.toFixed(6),
    "RSENSOR rail 0 " + sensorResistance.toFixed(6),
    "VSENSOR sense 0 DC " + senseVoltage.toFixed(5),
    "BCTRL ctrl 0 V={" + ctrlExpr + "}",
    coilBranch.trimEnd(),
    "BCTRLLOAD rail 0 I={abs(I(VCOIL))}",
    "SRELAY bus pump_in ctrl 0 SWRELAY",
    ".model SWRELAY SW(Ron=0.05 Roff=1e9 Vt=" + switchThreshold.toFixed(4) + " Vh=0.1)",
    "VPUMP pump_in motor_in DC 0",
    "RMOTOR motor_in motor_l " + motorResistance.toFixed(6),
    "LMOTOR motor_l 0 10m",
    ".tran 0.1m 10m",
    ".save v(src) v(bus) v(rail) v(ctrl) v(pump_in) i(VMAIN) i(VPUMP) i(VCOIL) i(VREGSENSE)",
    ".end",
    ""
  ].join("\n");
}

function readValue(values, name) {
  const n = Number(values[name.toLowerCase()]);
  return Number.isFinite(n) ? n : 0;
}

async function simulateCircuitInternal(config, options = {}) {
  const disconnected = options.disconnected || [];
  if (disconnected.length) {
    return {
      engine: ENGINE_VERSION, valid: false, pumpOn: false, relayClosed: false,
      issue: "FALLO DE CONEXIÓN: " + disconnected.join(", ") + ". El circuito está abierto.",
      loadedSourceV: 0, totalCurrent: 0, actualPower: 0, pumpTerminalV: 0,
      sourceCapacity: cleanNumber((config.find(p => p.id === "source") || {}).current, 1),
      controlPowered: false, ctrlReady: false, sensorReady: false, regulatorReady: false,
      relayReady: false, wiringOk: false, overload: 0
    };
  }
  const netlist = buildNetlist(config, options);
  const result = await runNetlist(netlist);
  const v = result.values;
  const sourceVoltage = Math.max(0, readValue(v, "v(src)"));
  const loadedSourceV = Math.max(0, readValue(v, "v(bus)"));
  const railV = Math.max(0, readValue(v, "v(rail)"));
  const controlV = Math.max(0, readValue(v, "v(ctrl)"));
  const pumpTerminalV = Math.max(0, readValue(v, "v(pump_in)"));
  const totalCurrent = Math.abs(readValue(v, "i(vmain)"));
  const pumpCurrent = Math.abs(readValue(v, "i(vpump)"));
  const coilCurrent = Math.abs(readValue(v, "i(vcoil)"));
  const regulatorOutputCurrent = Math.abs(readValue(v, "i(vregsense)"));
  const source = config.find(p => p.id === "source") || {};
  const regulator = config.find(p => p.id === "regulator") || {};
  const controller = config.find(p => p.id === "controller") || {};
  const sensor = config.find(p => p.id === "sensor") || {};
  const relay = config.find(p => p.id === "relay") || {};
  const pump = config.find(p => p.id === "pump") || {};
  const sourceCapacity = cleanNumber(source.current, 1);
  const regulatorInputMin = String(regulator.type || "").includes("LM2596") ? 4.5 : 7;
  const regulatorReady = String(regulator.type || "").includes("Bypass")
    ? loadedSourceV >= 4.75 && loadedSourceV <= 5.25
    : loadedSourceV >= regulatorInputMin && loadedSourceV <= 40 &&
      railV >= cleanNumber(regulator.voltage, 5) * 0.9 &&
      regulatorOutputCurrent <= cleanNumber(regulator.current, 1);
  const ctrlRated = cleanNumber(controller.voltage, 5);
  const sensorRated = cleanNumber(sensor.voltage, 5);
  const ctrlReady = railV >= ctrlRated * 0.9 && railV <= ctrlRated * 1.1;
  const sensorReady = railV >= sensorRated * 0.9 && railV <= sensorRated * 1.1;
  const isMosfet = String(relay.type || "").includes("MOSFET");
  const controllerOutput = String(controller.type || "").includes("ESP32") ? 3.3 : 5;
  const relayReady = isMosfet ? controllerOutput >= 2.5 : controllerOutput >= cleanNumber(relay.voltage, 5) * 0.7;
  const relayClosed = controlV >= 2.5 && relayReady;
  const pumpRatedVoltage = cleanNumber(pump.voltage, 12);
  const pumpVoltageRatio = pumpTerminalV / pumpRatedVoltage;
  const pumpVoltageOK = pumpVoltageRatio >= 0.65 && pumpVoltageRatio <= 1.1;
  const pumpOn = !!options.running && !!options.soilDry && ctrlReady && sensorReady && relayClosed && pumpVoltageOK && pumpCurrent > 0.001 && totalCurrent <= sourceCapacity;
  const overload = Math.max(0, totalCurrent - sourceCapacity);
  let issue = "Simulación SPICE completada. Sistema en reposo.";
  if (options.running && !regulatorReady) issue = "FALLO: la etapa reguladora no entrega la tensión requerida.";
  else if (options.running && !ctrlReady) issue = "FALLO: tensión del rail fuera del rango admitido por el controlador.";
  else if (options.running && !sensorReady) issue = "FALLO: el sensor no recibe alimentación suficiente.";
  else if (options.running && !relayReady) issue = "FALLO: la salida de control no acciona el elemento de conmutación.";
  else if (options.running && overload > 0) issue = "PROTECCIÓN: la corriente calculada supera la capacidad nominal de la fuente.";
  else if (options.running && soilDry && relayClosed && !pumpVoltageOK) issue = "FALLO: la tensión en bornes de la bomba está fuera del rango de funcionamiento modelado.";
  else if (pumpOn) issue = "Circuito operativo: el solver SPICE confirma tensión y corriente en la carga del aspersor.";
  else if (options.running && !soilDry) issue = "Sensor: humedad suficiente; el aspersor permanece apagado.";
  else if (options.running) issue = "El circuito está alimentado, pero la bomba no recibe corriente.";
  return {
    engine: ENGINE_VERSION, valid: true, points: result.points, pumpOn,
    relayClosed, loadedSourceV, railV, controlV,
    totalCurrent, pumpCurrent, coilCurrent, regulatorOutputCurrent, sourceVoltage, pumpVoltageRatio, pumpVoltageOK, actualPower: sourceVoltage * totalCurrent,
    pumpTerminalV, sourceCapacity, regulatorReady, ctrlReady, sensorReady,
    relayReady, wiringOk: true, controlPowered: ctrlReady && sensorReady,
    overload, issue, modelNote: "Solver ngspice real. El regulador se representa como fuente ideal regulada con límites de entrada/corriente; la bomba es una carga R-L equivalente calculada desde sus datos nominales. No sustituye el modelo de fabricante ni simula la mecánica/hidráulica."
  };
}

export function simulateCircuit(config, options = {}) {
  const task = simulationQueue.then(() => simulateCircuitInternal(config, options));
  simulationQueue = task.catch(() => {});
  return task;
}

export { buildNetlist };
