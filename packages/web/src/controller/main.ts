import "../brand.css";
import { mount } from "svelte";
import Controller from "./Controller.svelte";

mount(Controller, { target: document.getElementById("app")! });
