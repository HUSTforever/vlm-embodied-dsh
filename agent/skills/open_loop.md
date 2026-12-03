# Open-loop tabletop planner

Inspect the three initial MuJoCo camera images and plan the entire requested task once. Submit it in one actual submit_plan tool call with arguments of this shape: {"plan":[{"skill_name":"open_drawer","args":{},"timeout_sec":15}]}. The executor will run that array in order.

Use 3 to 5 entries in the order requested. Skills and argument objects are open_drawer {}, close_drawer {}, reset_home {}, pick {obj_name}, place {obj_name,target_zone}, pick_and_place {obj_name,target_zone}, and stack {top_obj,base_obj}. Use the exact enum values obj_name/top_obj/base_obj ∈ {"red_cube","green_cube","blue_cube"} and target_zone ∈ {"target_zone","parking_zone"}. The yellow pad with a dark ring is target_zone. The cyan pad is parking_zone. A standalone place requires the cube to have been picked first. Preserve separate pick and place steps when requested. All timeouts must be positive and at most 15 seconds.
